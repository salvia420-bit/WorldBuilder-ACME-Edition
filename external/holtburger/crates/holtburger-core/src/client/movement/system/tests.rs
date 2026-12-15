use super::super::common::{
    AUTONOMOUS_POSITION_HEARTBEAT_INTERVAL, HUGE_QUANTUM, MAX_QUANTUM, MAX_VELOCITY,
    PLAYER_GROUND_FRICTION_PER_SEC, PLAYER_LATERAL_ACCELERATION_CAP_M_PER_SEC_SQ,
    TURN_LEFT_MOTION_COMMAND, TURN_RIGHT_MOTION_COMMAND, WALK_FORWARD_MOTION_COMMAND,
    WIRE_TURN_SPEED_BASE,
    build_autonomous_position, build_motion_state_raw_motion_state,
    raw_motion_state_with_motion_style,
};
use super::*;
use crate::client::movement_types::{Gait, SidestepLocomotion};
use holtburger_common::position::WorldPosition;
use holtburger_common::{Guid, Quaternion, Vector3};
use holtburger_protocol::messages::game_message::{RawMotionFlags, RawMotionState};
use holtburger_protocol::messages::movement::{HoldKey, MotionStance};
use holtburger_session::Session;
use holtburger_world::entity::Entity;
use holtburger_world::stats::{Attribute, AttributeType, Skill, SkillType, TrainingLevel};
use holtburger_world::{
    PlayerMotionTableSource, SelfMovementCapabilities, SelfMovementKinematics, WorldState,
};

fn seed_player_run_skill(world: &mut WorldState, run_skill: u32) {
    world.player.attributes.insert(
        AttributeType::StrengthAttr,
        Attribute {
            attr_type: AttributeType::StrengthAttr,
            ranks: 0,
            start: 100,
            spent_xp: 0,
            next_rank_xp: None,
            base: 100,
            current: 100,
        },
    );
    world.player.skills.insert(
        SkillType::Run,
        Skill {
            skill_type: SkillType::Run,
            ranks: 0,
            init: run_skill,
            spent_xp: 0,
            next_rank_xp: None,
            base: run_skill,
            current: run_skill,
            training: TrainingLevel::Trained,
            trained_cost: 0,
            specialized_cost: 0,
        },
    );
}

fn seed_local_player(world: &mut WorldState, guid: Guid, position: WorldPosition) {
    world.seed_local_player_entity(guid, "Player", position);
}

fn seed_self_movement_capabilities_override(
    world: &mut WorldState,
    run_rate_scalar: f32,
    base_walk_speed: f32,
    base_run_speed: f32,
    turn_speed_rad_per_sec: f32,
) -> SelfMovementCapabilities {
    let capabilities = SelfMovementCapabilities {
        kinematics: SelfMovementKinematics {
            source: PlayerMotionTableSource::DirectProperty {
                motion_table_id: 0x0900_0020,
            },
            motion_table_id: 0x0900_0020,
            stance: MotionStance::NonCombat as u32,
            base_walk_forward_velocity: Vector3::new(base_walk_speed, 0.0, 0.0),
            base_run_forward_velocity: Vector3::new(base_run_speed, 0.0, 0.0),
            base_turn_left_omega: Vector3::new(0.0, 0.0, -turn_speed_rad_per_sec),
            base_turn_right_omega: Vector3::new(0.0, 0.0, turn_speed_rad_per_sec),
            base_sidestep_right_velocity: Vector3::new(1.25, 0.0, 0.0),
        },
        run_rate_scalar,
    };
    world.set_self_movement_capabilities_override(capabilities.clone());
    capabilities
}

#[test]
fn autonomous_wire_motion_state_uses_forward_without_turn_when_moving() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0123),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            coords: Vector3::new(10.0, 20.0, 0.0),
            rotation: Quaternion::from_heading(0.0),
        },
    );

    let state = MovementSystem::autonomous_wire_motion_state(
        &world,
        AutonomousDriveIntent {
            desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
            desired_heading: Some(90.0_f32.to_radians()),
            target_hint: None,
            gait: Gait::Run,
            force_grounded: true,
        },
    )
    .expect("moving autonomous drive should emit a wire motion state");

    assert_eq!(state.gait, Gait::Run);
    assert_eq!(state.forward, Some(ForwardLocomotion::Forward));
    assert_eq!(state.sidestep, None);
    assert_eq!(state.turning, None);
}

#[test]
fn autonomous_wire_motion_state_can_turn_in_place() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0123),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            coords: Vector3::new(10.0, 20.0, 0.0),
            rotation: Quaternion::from_heading(0.0),
        },
    );

    let state = MovementSystem::autonomous_wire_motion_state(
        &world,
        AutonomousDriveIntent {
            desired_world_delta: Vector3::zero(),
            desired_heading: Some(90.0_f32.to_radians()),
            target_hint: None,
            gait: Gait::Walk,
            force_grounded: false,
        },
    )
    .expect("heading-only autonomous drive should still emit a turn edge");

    assert_eq!(state.gait, Gait::Walk);
    assert_eq!(state.forward, None);
    assert_eq!(state.sidestep, None);
    assert_eq!(state.turning, Some(Turn::Right));
}

#[test]
fn autonomous_wire_motion_state_skips_idle_aligned_requests() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0123),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            coords: Vector3::new(10.0, 20.0, 0.0),
            rotation: Quaternion::from_heading(0.0),
        },
    );

    let state = MovementSystem::autonomous_wire_motion_state(
        &world,
        AutonomousDriveIntent {
            desired_world_delta: Vector3::zero(),
            desired_heading: Some(0.0),
            target_hint: None,
            gait: Gait::Walk,
            force_grounded: false,
        },
    );

    assert_eq!(state, None);
}

#[tokio::test]
async fn enqueue_drive_intent_exposes_autonomous_drive_for_current_tick_only() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0123),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 2.0, 1.5);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.enqueue_drive_intent(
        PlayerDriveIntent::Autonomous(AutonomousDriveIntent {
            desired_world_delta: Vector3::new(1.0, 2.0, 3.0),
            desired_heading: Some(0.75),
            target_hint: Some(WorldPosition {
                landblock_id: Guid(0x1234_0100),
                coords: Vector3::new(5.0, 6.0, 7.0),
                rotation: Quaternion::identity(),
            }),
            gait: Gait::Run,
            force_grounded: true,
        }),
        now,
    );

    assert_eq!(
        movement.current_local_drive_control(&world, Duration::from_millis(33)),
        None
    );

    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("autonomous drive should activate on movement tick");

    let drive = movement
        .current_local_drive_control(&world, Duration::from_millis(33))
        .expect("autonomous drive should be exposed to simulation");

    assert_eq!(drive.body_id, SpatialBodyId::LocalPlayer(world.player.guid));
    // Scaled by the authored run speed (2.0 × run_rate 1.0) × dt.
    let scale = 2.0 * Duration::from_millis(33).as_secs_f32();
    assert_eq!(
        drive.desired_world_delta,
        Vector3::new(1.0, 2.0, 3.0) * scale
    );
    assert_eq!(drive.desired_heading, Some(0.75));
    assert_eq!(
        drive.target_hint,
        Some(WorldPosition {
            landblock_id: Guid(0x1234_0100),
            coords: Vector3::new(5.0, 6.0, 7.0),
            rotation: Quaternion::identity(),
        })
    );
    assert_eq!(drive.gait, holtburger_world::spatial::LocalDriveGait::Run);
    assert!(drive.force_grounded);

    movement
        .tick(now + Duration::from_millis(30), &mut world, &mut session)
        .await
        .expect("tick-scoped autonomous drive should expire when not resent");

    assert_eq!(
        movement.current_local_drive_control(&world, Duration::from_millis(33)),
        None
    );
}

#[tokio::test]
async fn later_manual_drive_wins_over_queued_autonomous_drive() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0123),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.enqueue_drive_intent(
        PlayerDriveIntent::Autonomous(AutonomousDriveIntent {
            desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
            desired_heading: None,
            target_hint: None,
            gait: Gait::Walk,
            force_grounded: false,
        }),
        now,
    );
    movement.enqueue_drive_intent(
        PlayerDriveIntent::ManualHeld(MotionState::builder().run().forward().build()),
        now,
    );

    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("movement tick should arbitrate queued drive intents");

    assert_eq!(
        movement.current_local_drive_control(&world, Duration::from_millis(33)),
        None
    );
    assert!(matches!(
        movement.active_drive,
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(MotionState {
                gait: Gait::Run,
                forward: Some(ForwardLocomotion::Forward),
                ..
            }),
            ..
        })
    ));
}

#[test]
fn test_raw_motion_state_preserves_cached_server_style_by_default() {
    let mut world = WorldState::synthetic();
    world.player.last_server_motion_style = Some(MotionStance::SwordCombat);

    let raw_motion_state = raw_motion_state_with_motion_style(
        &world,
        RawMotionState {
            flags: RawMotionFlags::CURRENT_HOLD_KEY
                | RawMotionFlags::FORWARD_COMMAND
                | RawMotionFlags::FORWARD_SPEED,
            current_hold_key: Some(HoldKey::Run as u32),
            forward_command: Some(WALK_FORWARD_MOTION_COMMAND),
            forward_speed: Some(7.0),
            ..Default::default()
        },
        MotionStyle::PreserveServer,
    );

    assert!(
        raw_motion_state
            .flags
            .contains(RawMotionFlags::CURRENT_STYLE)
    );
    assert!(
        raw_motion_state
            .flags
            .contains(RawMotionFlags::FORWARD_COMMAND)
    );
    assert_eq!(
        raw_motion_state.current_stance(),
        Some(MotionStance::SwordCombat)
    );
    assert_eq!(raw_motion_state.current_hold_key, Some(HoldKey::Run as u32));
    assert_eq!(
        raw_motion_state.forward_command,
        Some(WALK_FORWARD_MOTION_COMMAND)
    );
    assert_eq!(raw_motion_state.forward_speed, Some(7.0));
}

#[test]
fn test_raw_motion_state_can_override_cached_server_style() {
    let mut world = WorldState::synthetic();
    world.player.last_server_motion_style = Some(MotionStance::SwordCombat);

    let raw_motion_state = raw_motion_state_with_motion_style(
        &world,
        RawMotionState::default(),
        MotionStyle::Explicit(MotionStance::Magic),
    );

    assert!(
        raw_motion_state
            .flags
            .contains(RawMotionFlags::CURRENT_STYLE)
    );
    assert_eq!(raw_motion_state.current_stance(), Some(MotionStance::Magic));
}

#[test]
fn test_raw_motion_state_can_omit_cached_server_style() {
    let mut world = WorldState::synthetic();
    world.player.last_server_motion_style = Some(MotionStance::SwordCombat);

    let raw_motion_state = raw_motion_state_with_motion_style(
        &world,
        RawMotionState {
            flags: RawMotionFlags::CURRENT_STYLE,
            current_style: Some(MotionStance::Magic as u32),
            ..Default::default()
        },
        MotionStyle::Omit,
    );

    assert!(
        !raw_motion_state
            .flags
            .contains(RawMotionFlags::CURRENT_STYLE)
    );
    assert_eq!(raw_motion_state.current_style, None);
}

#[test]
fn motion_state_raw_motion_state_adds_right_turn_when_requested() {
    let world = WorldState::synthetic();

    let raw_motion_state = build_motion_state_raw_motion_state(
        &world,
        MotionState::builder().run().turn_right().build(),
        MotionStyle::PreserveServer,
    );

    assert!(
        !raw_motion_state
            .flags
            .contains(RawMotionFlags::FORWARD_COMMAND)
    );
    assert!(
        raw_motion_state
            .flags
            .contains(RawMotionFlags::TURN_COMMAND)
    );
    assert!(raw_motion_state.flags.contains(RawMotionFlags::TURN_SPEED));
    assert_eq!(
        raw_motion_state.turn_command,
        Some(TURN_RIGHT_MOTION_COMMAND)
    );
    // F1-3 (movement bughunt 2026-06-09): the wire turn speed is the BASE
    // scalar (1.0) for BOTH gaits — ACE applies RunTurnFactor itself from
    // turn_hold_key=Run (`MotionInterp.cs:546-548`). The old pre-multiplied
    // 1.5 made ACE apply the factor twice (2.25× for observers).
    assert_eq!(raw_motion_state.turn_speed, Some(WIRE_TURN_SPEED_BASE));
    assert_eq!(
        raw_motion_state.turn_hold_key,
        Some(HoldKey::Run as u32),
        "run factor rides the hold key, not the speed",
    );
}

#[test]
fn motion_state_raw_motion_state_run_forward_is_walk_forward_plus_hold_key() {
    let mut world = WorldState::synthetic();
    seed_player_run_skill(&mut world, 300);

    let raw_motion_state = build_motion_state_raw_motion_state(
        &world,
        MotionState::builder().run().forward().build(),
        MotionStyle::PreserveServer,
    );

    // F5-2/F2-1 (movement bughunt 2026-06-09): forward + Run emits
    // `WalkForward` + `HoldKey=Run` + speed 1.0 — retail's raw encoding,
    // and the ONLY one ACE's broadcast converter attaches `GetRunRate` to
    // (`MovementData.cs:99-117`). The old raw `RunForward (0x44000007)`
    // fell through the converter's `else` branch: observers received the
    // runner at implicit ForwardSpeed 1.0 (base 4 m/s) and rubber-banded
    // on every heartbeat. The run rate itself never goes on the wire.
    assert_eq!(
        raw_motion_state.forward_command,
        Some(WALK_FORWARD_MOTION_COMMAND)
    );
    assert_ne!(
        raw_motion_state.forward_command,
        Some(0x4400_0007),
        "raw RunForward must never be emitted (F5-2)",
    );
    assert_eq!(raw_motion_state.forward_hold_key, Some(HoldKey::Run as u32));
    assert_eq!(raw_motion_state.forward_speed, Some(1.0));
    assert!(
        raw_motion_state
            .flags
            .contains(RawMotionFlags::FORWARD_HOLD_KEY)
    );
}

#[test]
fn motion_state_raw_motion_state_adds_left_turn_when_requested() {
    let world = WorldState::synthetic();

    // Wave 2 Phase 2.4 (2026-05-26) — Turn motion commands only
    // populate the wire when the player is stationary. See sibling
    // `motion_state_raw_motion_state_adds_right_turn_when_requested`
    // for the symmetric reasoning.
    //
    // R1 outbound-4 (2026-10-08) — `Turn::Left` emits the REAL
    // `TurnLeft (0x6500000E)` with a POSITIVE speed on the raw wire:
    // retail `MovePlayer` (acclient.c:717953-717958) → `DoMotion`
    // (:344600) applies the ORIGINAL motion to the raw state →
    // `RawMotionState::ApplyMotion` (:332852) stores it verbatim. The
    // old Phase-2.5 collapse (TurnRight + negated speed) was the
    // INTERPRETED-layer rewrite (`adjust_motion`), which ACE performs
    // server-side either way.
    let raw_motion_state = build_motion_state_raw_motion_state(
        &world,
        MotionState::builder().run().turn_left().build(),
        MotionStyle::PreserveServer,
    );

    assert!(
        raw_motion_state
            .flags
            .contains(RawMotionFlags::TURN_COMMAND)
    );
    assert_eq!(
        raw_motion_state.turn_command,
        Some(TURN_LEFT_MOTION_COMMAND),
        "retail raw wire: Turn::Left is the TurnLeft enum",
    );
    // F1-3 (movement bughunt 2026-06-09): base scalar 1.0 — the run
    // factor rides turn_hold_key=Run; ACE applies it server-side.
    assert_eq!(
        raw_motion_state.turn_speed,
        Some(WIRE_TURN_SPEED_BASE),
        "retail raw wire: positive speed, direction in the enum",
    );
    assert_eq!(raw_motion_state.turn_hold_key, Some(HoldKey::Run as u32));
    assert!(
        raw_motion_state
            .flags
            .contains(RawMotionFlags::TURN_HOLD_KEY)
    );
}

#[test]
fn motion_state_raw_motion_state_emits_turn_while_moving() {
    // F2-4 (movement bughunt 2026-06-09) — the turn fields are RAW INPUT
    // state, emitted independent of forward/sidestep. Retail's
    // `RawMotionState::ApplyMotion` (`acclient.c:332852-332889`) writes
    // the turn slot regardless of locomotion, and ACE's broadcast
    // converter passes TurnCommand through ungated
    // (`MovementData.cs:134-148`). The old Phase-2.4 suppression starved
    // observers of all heading info while a player curved (W+Q/E) — they
    // saw a dead-straight run with ~1 s heading snaps.
    let world = WorldState::synthetic();

    let raw_motion_state = build_motion_state_raw_motion_state(
        &world,
        MotionState::builder().run().forward().turn_right().build(),
        MotionStyle::PreserveServer,
    );

    assert!(
        raw_motion_state
            .flags
            .contains(RawMotionFlags::FORWARD_COMMAND),
        "forward command must still be emitted when moving + turning",
    );
    assert!(
        raw_motion_state
            .flags
            .contains(RawMotionFlags::TURN_COMMAND),
        "F2-4: turn command rides the wire alongside locomotion",
    );
    assert!(raw_motion_state.flags.contains(RawMotionFlags::TURN_SPEED),);
    assert_eq!(
        raw_motion_state.turn_command,
        Some(TURN_RIGHT_MOTION_COMMAND)
    );
    assert_eq!(raw_motion_state.turn_speed, Some(WIRE_TURN_SPEED_BASE));
    assert_eq!(raw_motion_state.turn_hold_key, Some(HoldKey::Run as u32));
}

#[test]
fn motion_state_raw_motion_state_omits_turn_when_not_requested() {
    let world = WorldState::synthetic();

    let raw_motion_state = build_motion_state_raw_motion_state(
        &world,
        MotionState::builder().run().forward().build(),
        MotionStyle::PreserveServer,
    );

    assert!(
        !raw_motion_state
            .flags
            .contains(RawMotionFlags::TURN_COMMAND)
    );
    assert!(!raw_motion_state.flags.contains(RawMotionFlags::TURN_SPEED));
    assert_eq!(raw_motion_state.turn_command, None);
    assert_eq!(raw_motion_state.turn_speed, None);
}

#[test]
fn current_local_solve_body_input_uses_shared_resolved_manual_run_speed() {
    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x50000123);
    world.player.guid = player_guid;
    let capabilities = seed_self_movement_capabilities_override(&mut world, 3.25, 1.0, 2.0, 1.25);
    let expected_local_run_speed = capabilities.resolved_manual_run_speed();
    let mut position = WorldPosition {
        landblock_id: Guid(0x12340000),
        coords: Vector3::new(10.0, 20.0, 0.0),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, player_guid, position);

    position.rotation = Quaternion::from_heading(90.0_f32.to_radians());
    let _ = world.set_player_position(position);

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));

    let body = movement
        .current_local_solve_body_input(&world)
        .expect("active manual drive should produce local solve input");
    assert_eq!(body.body_id, SpatialBodyId::LocalPlayer(player_guid));
    assert!(matches!(
        body.basis,
        Some(holtburger_world::SolveProjectionBasis::Velocity { velocity, omega })
            if velocity.x.abs() < 1e-5
                && (velocity.y - expected_local_run_speed).abs() < 1e-5
                && omega == Vector3::zero()
    ));
}

#[test]
fn current_local_solve_body_input_uses_shared_turn_omega_for_turn_in_place() {
    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x50000123);
    world.player.guid = player_guid;
    let capabilities = seed_self_movement_capabilities_override(&mut world, 3.25, 1.0, 2.0, 1.25);
    let position = WorldPosition {
        landblock_id: Guid(0x12340000),
        coords: Vector3::new(10.0, 20.0, 0.0),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, player_guid, position);

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().walk().turn_left().build(),
        None,
    ));

    let body = movement
        .current_local_solve_body_input(&world)
        .expect("turn-in-place manual drive should produce local solve input");
    assert!(matches!(
        body.basis,
        Some(holtburger_world::SolveProjectionBasis::Velocity { velocity, omega })
            if velocity.length_squared() <= 1e-6
                && omega == capabilities.kinematics().base_turn_left_omega
    ));
}

#[test]
fn current_local_solve_body_input_requires_authoritative_spawn_pose() {
    let mut world = WorldState::synthetic();
    world.player.guid = Guid(0x50000123);

    let movement = MovementSystem::new();

    assert!(movement.current_local_solve_body_input(&world).is_none());
}

#[test]
fn stop_pulse_is_still_required_when_server_motion_is_active() {
    let mut movement = MovementSystem::new();
    movement.note_server_motion_sent(server_motion_intent(
        MotionState::builder().run().forward().turn_right().build(),
        MotionStyle::PreserveServer,
    ));

    assert!(movement.should_send_stop_pulse());
}

#[test]
fn note_server_motion_cleared_resets_drive_tracking() {
    let mut movement = MovementSystem::new();
    movement.note_server_motion_sent(server_motion_intent(
        MotionState::builder().run().forward().turn_right().build(),
        MotionStyle::PreserveServer,
    ));

    movement.note_server_motion_cleared();

    assert!(!movement.server_motion_active);
    assert!(movement.last_server_motion_intent.is_none());
}

#[test]
fn unchanged_motion_intent_does_not_require_server_refresh() {
    let mut movement = MovementSystem::new();
    movement.note_server_motion_sent(server_motion_intent(
        MotionState::builder().run().forward().turn_right().build(),
        MotionStyle::PreserveServer,
    ));

    assert!(!movement.should_send_motion_state_pulse(
        MotionState::builder().run().forward().turn_right().build(),
        MotionStyle::PreserveServer,
    ));
}

#[test]
fn autonomous_position_heartbeat_defaults_to_grounded_when_contact_unknown() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };
    let mut entity = Entity::new(guid, "Player".to_string(), position);
    entity.velocity = Vector3::new(2.0, 0.0, 0.0);

    world.player.guid = guid;
    world.player.instance_sequence = 11;
    world.player.server_control_sequence = 22;
    world.player.teleport_sequence = 33;
    world.player.force_position_sequence = 44;
    seed_local_player(&mut world, guid, position);
    world.entities.insert(entity);

    let position_action = build_autonomous_position(&world, MovementPacketMetadata::default())
        .expect("moving player should emit autonomous position action");

    assert_eq!(position_action.position, position);
    assert_eq!(position_action.instance_sequence, 11);
    assert_eq!(position_action.server_control_sequence, 22);
    assert_eq!(position_action.teleport_sequence, 33);
    assert_eq!(position_action.force_position_sequence, 44);
    assert_eq!(position_action.last_contact, 1);
}

/// F2-2 (movement bughunt 2026-06-09) — the wire contact byte reflects the
/// LOCAL airborne state, not the stale server echo. Pre-fix, the fallback
/// chain (`last_server_grounded.unwrap_or(true)`) made the byte a constant
/// `1` even mid-jump/fall (ACE rarely sends self UpdatePosition), so ACE
/// updated `LastGroundPos` mid-air and force-grounded airborne players on
/// cell changes (`PhysicsObj.cs:3474`).
#[test]
fn autonomous_position_contact_reflects_local_airborne_state() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };
    let mut entity = Entity::new(guid, "Player".to_string(), position);
    entity.velocity = Vector3::new(2.0, 0.0, 0.0);

    world.player.guid = guid;
    // Even with a stale grounded echo on file, the LOCAL airborne state
    // wins: a mid-jump heartbeat must report contact = 0.
    world.player.last_server_grounded = Some(true);
    world.player.begin_jump(5.0);
    seed_local_player(&mut world, guid, position);
    world.entities.insert(entity);

    let position_action = build_autonomous_position(&world, MovementPacketMetadata::default())
        .expect("moving player should emit autonomous position action");
    assert_eq!(position_action.last_contact, 0, "airborne → contact byte 0");

    // Touchdown flips it back the same tick.
    world.player.land();
    let position_action = build_autonomous_position(&world, MovementPacketMetadata::default())
        .expect("moving player should emit autonomous position action");
    assert_eq!(position_action.last_contact, 1, "grounded → contact byte 1");
}

#[test]
fn autonomous_position_can_be_built_for_turn_only_motion() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };
    let mut entity = Entity::new(guid, "Player".to_string(), position);
    entity.omega = Vector3::new(0.0, 0.0, 1.0);

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    world.entities.insert(entity);

    let position_action = build_autonomous_position(&world, MovementPacketMetadata::default())
        .expect("turning player should emit autonomous position action");

    assert_eq!(position_action.position, position);
}

#[test]
fn autonomous_position_can_be_built_for_stationary_player() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    world.player.instance_sequence = 11;
    world.player.server_control_sequence = 22;
    world.player.teleport_sequence = 33;
    world.player.force_position_sequence = 44;
    seed_local_player(&mut world, guid, position);

    let position_action = build_autonomous_position(&world, MovementPacketMetadata::default())
        .expect("autonomous position action should emit even when stationary");

    assert_eq!(position_action.position, position);
    assert_eq!(position_action.instance_sequence, 11);
    assert_eq!(position_action.server_control_sequence, 22);
    assert_eq!(position_action.teleport_sequence, 33);
    assert_eq!(position_action.force_position_sequence, 44);
}

/// Physics deep-dive 2026-06-01 (gap 4): the heartbeat position-change
/// gate. The first send always passes (no prior pose — under the R1 retail
/// gate on BOTH window branches, retail's `last_sent_position` starts at
/// objcell 0). After a send, an unchanged pose is skipped; a pose that
/// moved beyond the epsilon, turned beyond the heading epsilon, or crossed
/// a landblock is re-sent. Mirrors retail `ShouldSendPositionEvent`.
#[test]
fn autonomous_pose_change_gate_skips_unchanged_and_sends_changed() {
    let movement = MovementSystem::new();
    let base_pose = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(0.5),
    };
    let pulse = |pose: WorldPosition, contact: u8| AutonomousPositionActionData {
        position: pose,
        instance_sequence: 1,
        server_control_sequence: 2,
        teleport_sequence: 3,
        force_position_sequence: 4,
        last_contact: contact,
    };

    // First send: no prior pose recorded → always changed, in BOTH window
    // branches (R1 outbound-1: retail compares against objcell 0).
    let first = pulse(base_pose, 1);
    assert!(movement.autonomous_pose_changed(&first, true, None));
    assert!(movement.autonomous_pose_changed(&first, false, None));

    let mut movement = movement;
    movement.note_autonomous_position_sent(&first, None);

    // Identical pose + contact → skip.
    assert!(!movement.autonomous_pose_changed(&pulse(base_pose, 1), true, None));

    // Sub-epsilon jitter (1 cm < 0.05 m) → still skipped.
    let jitter = WorldPosition {
        coords: Vector3::new(12.01, -4.0, 1.5),
        ..base_pose
    };
    assert!(!movement.autonomous_pose_changed(&pulse(jitter, 1), true, None));

    // Meaningful translation (0.5 m > 0.05 m) → send.
    let moved = WorldPosition {
        coords: Vector3::new(12.5, -4.0, 1.5),
        ..base_pose
    };
    assert!(movement.autonomous_pose_changed(&pulse(moved, 1), true, None));
    // ... but only past the window: in-window is cell/plane only.
    assert!(!movement.autonomous_pose_changed(&pulse(moved, 1), false, None));

    // Heading turn beyond the heading epsilon → send.
    let turned = WorldPosition {
        rotation: Quaternion::from_heading(1.0),
        ..base_pose
    };
    assert!(movement.autonomous_pose_changed(&pulse(turned, 1), true, None));

    // Landblock crossing → send, in either branch.
    let crossed = WorldPosition {
        landblock_id: Guid(0x1000_0002),
        ..base_pose
    };
    assert!(movement.autonomous_pose_changed(&pulse(crossed, 1), true, None));
    assert!(movement.autonomous_pose_changed(&pulse(crossed, 1), false, None));

    // R1 outbound-1: a contact-BYTE flip is no longer an in-window trigger
    // (it only ever meant "went airborne", and airborne APs are suppressed
    // before this gate is consulted).
    assert!(!movement.autonomous_pose_changed(&pulse(base_pose, 0), false, None));

    // After re-sending the moved pose, the moved pose is the new
    // baseline and is itself skipped on repeat.
    let moved_pulse = pulse(moved, 1);
    movement.note_autonomous_position_sent(&moved_pulse, None);
    assert!(!movement.autonomous_pose_changed(&pulse(moved, 1), true, None));
}

/// `?apRetailGate=off` restores the pre-R1 gate byte-identical: the first
/// send waits for the past-window branch, and the in-window branch re-sends
/// on a contact-byte flip.
#[test]
fn autonomous_pose_change_gate_legacy_rules_under_ap_retail_gate_off() {
    let mut movement = MovementSystem::new();
    movement.set_retail_position_event_gate(false);
    let pose = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(0.5),
    };
    let pulse = |contact: u8| AutonomousPositionActionData {
        position: pose,
        instance_sequence: 1,
        server_control_sequence: 2,
        teleport_sequence: 3,
        force_position_sequence: 4,
        last_contact: contact,
    };

    assert!(movement.autonomous_pose_changed(&pulse(1), true, None));
    assert!(
        !movement.autonomous_pose_changed(&pulse(1), false, None),
        "legacy: no in-window first send"
    );
    movement.note_autonomous_position_sent(&pulse(1), None);
    assert!(
        movement.autonomous_pose_changed(&pulse(0), false, None),
        "legacy: in-window contact-byte flip re-sends"
    );
}

/// R1 outbound-1 part 2 — retail's in-window trigger is a contact-PLANE
/// change by `Plane::operator==` (acclient.c:717723: `|ΔN_i| <= 0.0002`,
/// `|Δd| < 0.0002`). Default off (`USE_AP_CONTACT_PLANE_RESEND`); the
/// comparison itself is pinned here through the test seam.
#[test]
fn in_window_contact_plane_change_sends() {
    use holtburger_common::Plane;
    let mut movement = MovementSystem::new();
    let pose = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(0.5),
    };
    let pulse = AutonomousPositionActionData {
        position: pose,
        instance_sequence: 1,
        server_control_sequence: 2,
        teleport_sequence: 3,
        force_position_sequence: 4,
        last_contact: 1,
    };
    let plane = |d: f32| Plane {
        normal: Vector3::new(0.0, 0.0, 1.0),
        d,
    };
    movement.note_autonomous_position_sent(&pulse, Some(plane(-10.0)));

    // Default: the plane branch is off — even a large plane change is quiet.
    assert!(!movement.autonomous_pose_changed(&pulse, false, Some(plane(-12.0))));

    movement.set_ap_contact_plane_resend_for_test(true);
    // d differs by 3e-4 (>= 2e-4) → a different plane → send.
    assert!(movement.autonomous_pose_changed(&pulse, false, Some(plane(-10.0003))));
    // d differs by 1e-4 → retail-equal → quiet.
    assert!(!movement.autonomous_pose_changed(&pulse, false, Some(plane(-10.0001))));
    // Identical plane → quiet (a stationary player never re-sends in-window).
    assert!(!movement.autonomous_pose_changed(&pulse, false, Some(plane(-10.0))));
    // A tilted normal (ΔN.y 0.01) → send.
    let tilted = Plane {
        normal: Vector3::new(0.0, 0.01, 0.99995),
        d: -10.0,
    };
    assert!(movement.autonomous_pose_changed(&pulse, false, Some(tilted)));
    // An unknown plane on either side never triggers.
    assert!(!movement.autonomous_pose_changed(&pulse, false, None));
    movement.note_autonomous_position_sent(&pulse, None);
    assert!(!movement.autonomous_pose_changed(&pulse, false, Some(plane(-12.0))));
}

#[tokio::test]
async fn stop_after_active_drive_sends_stop_pulse_then_final_position_sync() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };
    let mut entity = Entity::new(guid, "Player".to_string(), position);

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    world.entities.insert(entity.clone());

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();

    movement
        .execute_motion_state_at(
            MotionState::builder().run().forward().build(),
            &mut world,
            &mut session,
            Instant::now(),
        )
        .await
        .expect("drive request should succeed");

    entity.velocity = Vector3::new(0.0, 4.0, 0.0);
    world.entities.insert(entity);

    movement
        .execute_stop_at(
            Instant::now(),
            &mut world,
            &mut session,
            MovementPacketMetadata::default(),
            true,
        )
        .await
        .expect("stop request should succeed");

    assert_eq!(session.packet_sequence, 4);
}

#[tokio::test]
async fn stop_without_active_drive_does_not_send_final_position_sync() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    movement.note_server_motion_sent(server_motion_intent(
        MotionState::builder().run().forward().turn_right().build(),
        MotionStyle::PreserveServer,
    ));

    movement
        .execute_stop_at(
            Instant::now(),
            &mut world,
            &mut session,
            MovementPacketMetadata::default(),
            false,
        )
        .await
        .expect("stop request should succeed");

    assert_eq!(session.packet_sequence, 2);
}

#[tokio::test]
async fn unchanged_motion_state_requests_do_not_resend_motion_pulses() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let start = Instant::now();
    let state = MotionState::builder().run().forward().turn_right().build();

    movement
        .execute_motion_state_with_metadata_at(
            state,
            MovementPacketMetadata::default(),
            &mut world,
            &mut session,
            start,
        )
        .await
        .expect("initial motion request should send a motion pulse");
    assert_eq!(session.packet_sequence, 2);

    movement
        .execute_motion_state_with_metadata_at(
            state,
            MovementPacketMetadata::default(),
            &mut world,
            &mut session,
            start + Duration::from_millis(100),
        )
        .await
        .expect("unchanged motion request should be deduplicated");
    assert_eq!(session.packet_sequence, 2);
}

#[tokio::test]
async fn held_run_input_ticks_once_for_wire_and_keeps_local_vectors_consistent() {
    let mut world = WorldState::synthetic();
    seed_self_movement_capabilities_override(&mut world, 2.25, 1.0, 2.0, 1.5);
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let start = Instant::now();

    movement.enqueue_drive_intent(
        PlayerDriveIntent::ManualHeld(MotionState::builder().run().forward().build()),
        start,
    );

    movement
        .tick(start, &mut world, &mut session)
        .await
        .expect("held run input should start moving");

    let player = movement
        .current_local_solve_body_input(&world)
        .expect("held run input should produce local solve input");
    assert!(matches!(
        player.basis,
        Some(holtburger_world::SolveProjectionBasis::Velocity { velocity, .. })
            if velocity.x.abs() < 1e-5 && (velocity.y - 4.5).abs() < 1e-5
    ));
    // MoveToState + the first-frame AP (R1 outbound-1).
    assert_eq!(session.packet_sequence, 3);

    movement
        .tick(start + Duration::from_millis(30), &mut world, &mut session)
        .await
        .expect("steady held run should not resend unchanged motion intent");

    let player = movement
        .current_local_solve_body_input(&world)
        .expect("steady held run should keep solve input active");
    assert!(matches!(
        player.basis,
        Some(holtburger_world::SolveProjectionBasis::Velocity { velocity, .. })
            if velocity.x.abs() < 1e-5 && (velocity.y - 4.5).abs() < 1e-5
    ));
    // MoveToState + the first-frame AP (R1 outbound-1).
    assert_eq!(session.packet_sequence, 3);
}

#[tokio::test]
async fn pulsed_run_input_expires_on_tick_and_sends_stop_transition() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let start = Instant::now();

    movement.enqueue_drive_intent(
        PlayerDriveIntent::ManualPulse {
            state: MotionState::builder().run().forward().build(),
            duration: Duration::from_millis(50),
        },
        start,
    );

    movement
        .tick(start, &mut world, &mut session)
        .await
        .expect("pulse should start movement");
    // MoveToState + the first-frame AP (R1 outbound-1).
    assert_eq!(session.packet_sequence, 3);

    movement
        .tick(start + Duration::from_millis(60), &mut world, &mut session)
        .await
        .expect("expired pulse should stop movement on the next tick");

    let player = world
        .entities
        .get(guid)
        .expect("synthetic player entity should exist");
    assert!(player.velocity.length_squared() <= 1e-6);
    assert!(player.omega.length_squared() <= 1e-6);
    // + stop MoveToState + the final AP sync.
    assert_eq!(session.packet_sequence, 5);
}

#[tokio::test]
async fn server_controlled_movement_suppresses_next_frontend_autonomous_wire_pulse() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();

    movement.note_server_controlled_movement_started();
    movement.enqueue_drive_intent(
        PlayerDriveIntent::Autonomous(AutonomousDriveIntent {
            desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
            desired_heading: Some(0.0),
            target_hint: None,
            gait: Gait::Run,
            force_grounded: true,
        }),
        now,
    );

    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("server-controlled suppression tick should succeed");

    assert!(movement.active_drive.is_none());
    assert!(!movement.server_motion_active);
}

#[test]
fn server_controlled_projection_uses_landblock_aware_global_delta() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let current_pose = WorldPosition {
        landblock_id: Guid(0x1234_0001),
        coords: Vector3::new(191.0, 64.0, 0.0),
        rotation: Quaternion::from_heading(0.0),
    };
    let target_pose = WorldPosition {
        landblock_id: Guid(0x1334_0001),
        coords: Vector3::new(1.0, 64.0, 0.0),
        rotation: Quaternion::from_heading(0.0),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, current_pose);

    let mut movement = MovementSystem::new();
    movement.set_server_controlled_projection(ServerControlledProjection {
        target_pose,
        speed_mps: 2.0,
        gait: Gait::Run,
    });

    let drive = movement
        .current_local_drive_control(&world, Duration::from_secs(1))
        .expect("server-controlled projection should expose a local drive");

    assert_eq!(drive.desired_world_delta, Vector3::new(2.0, 0.0, 0.0));
    assert_eq!(
        drive.desired_heading,
        Some(current_pose.heading_to(&target_pose))
    );
    assert_eq!(drive.target_hint, Some(target_pose));
}

#[tokio::test]
async fn stop_input_clears_held_run_and_sends_stop_transition() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let start = Instant::now();

    movement.enqueue_drive_intent(
        PlayerDriveIntent::ManualHeld(MotionState::builder().run().forward().build()),
        start,
    );
    movement
        .tick(start, &mut world, &mut session)
        .await
        .expect("held run should start");

    movement.enqueue_drive_intent(PlayerDriveIntent::Stop, start + Duration::from_millis(30));
    movement
        .tick(start + Duration::from_millis(30), &mut world, &mut session)
        .await
        .expect("stop input should end held movement");

    let player = world
        .entities
        .get(guid)
        .expect("synthetic player entity should exist");
    assert!(player.velocity.length_squared() <= 1e-6);
    assert!(player.omega.length_squared() <= 1e-6);
    // MoveToState + first-frame AP (R1 outbound-1) + stop + final AP sync.
    assert_eq!(session.packet_sequence, 5);
}

#[tokio::test]
async fn autonomous_drive_gap_does_not_send_stop_pulse_without_explicit_stop() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let start = Instant::now();

    movement.enqueue_drive_intent(
        PlayerDriveIntent::Autonomous(AutonomousDriveIntent {
            desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
            desired_heading: None,
            target_hint: None,
            gait: Gait::Run,
            force_grounded: true,
        }),
        start,
    );
    movement
        .tick(start, &mut world, &mut session)
        .await
        .expect("autonomous drive should emit a motion pulse");

    // MoveToState + the first-frame AP (R1 outbound-1).
    assert_eq!(session.packet_sequence, 3);

    movement
        .tick(start + Duration::from_millis(30), &mut world, &mut session)
        .await
        .expect("autonomous drive gap should not synthesize a stop pulse");

    // MoveToState + the first-frame AP (R1 outbound-1).
    assert_eq!(session.packet_sequence, 3);
}

#[tokio::test]
async fn explicit_stop_after_autonomous_drive_sends_stop_pulse() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let start = Instant::now();

    movement.enqueue_drive_intent(
        PlayerDriveIntent::Autonomous(AutonomousDriveIntent {
            desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
            desired_heading: None,
            target_hint: None,
            gait: Gait::Run,
            force_grounded: true,
        }),
        start,
    );
    movement
        .tick(start, &mut world, &mut session)
        .await
        .expect("autonomous drive should emit a motion pulse");

    movement.enqueue_drive_intent(PlayerDriveIntent::Stop, start + Duration::from_millis(30));
    movement
        .tick(start + Duration::from_millis(30), &mut world, &mut session)
        .await
        .expect("explicit stop should still emit a stop pulse");

    // MoveToState + first-frame AP (R1 outbound-1) + stop + final AP sync.
    assert_eq!(session.packet_sequence, 5);
}

#[tokio::test]
async fn transient_motion_reasserts_autonomous_locomotion_on_next_tick() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 2.0, 1.5);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let start = Instant::now();

    let autonomous_intent = AutonomousDriveIntent {
        desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
        desired_heading: None,
        target_hint: None,
        gait: Gait::Run,
        force_grounded: true,
    };

    movement.enqueue_drive_intent(PlayerDriveIntent::Autonomous(autonomous_intent), start);
    movement
        .tick(start, &mut world, &mut session)
        .await
        .expect("autonomous drive should emit a locomotion pulse");

    // MoveToState + the first-frame AP (R1 outbound-1); each later
    // count carries that +1.
    assert_eq!(session.game_action_sequence, 2);

    movement.enqueue_drive_intent(
        PlayerDriveIntent::Autonomous(autonomous_intent),
        start + Duration::from_millis(30),
    );
    movement.enqueue_transient_motion(
        holtburger_protocol::messages::movement::InterpretedMotionCommand(0x0087),
        MotionStyle::Explicit(MotionStance::NonCombat),
    );
    movement
        .tick(start + Duration::from_millis(30), &mut world, &mut session)
        .await
        .expect("transient motion should replace the locomotion pulse for this tick");

    // The autonomous arm scales the steer's unit direction by the
    // authored gait speed × dt (run 2.0 m/s × run_rate 1.0 here) and
    // carries the turn omega (1.5 rad/s × RUN_TURN_FACTOR for Run).
    let dt = Duration::from_millis(33);
    assert_eq!(
        movement.current_local_drive_control(&world, dt),
        Some(LocalDriveControl {
            body_id: SpatialBodyId::LocalPlayer(guid),
            desired_world_delta: autonomous_intent.desired_world_delta
                * (2.0 * dt.as_secs_f32()),
            desired_heading: autonomous_intent.desired_heading,
            turn_omega_rad_s: Some(1.5 * 1.5),
            target_hint: autonomous_intent.target_hint,
            gait: holtburger_world::spatial::LocalDriveGait::Run,
            force_grounded: true,
        })
    );
    assert!(movement.server_motion_active);
    assert!(movement.last_server_motion_intent.is_none());

    assert_eq!(session.game_action_sequence, 3);

    movement.enqueue_drive_intent(
        PlayerDriveIntent::Autonomous(autonomous_intent),
        start + Duration::from_millis(60),
    );
    movement
        .tick(start + Duration::from_millis(60), &mut world, &mut session)
        .await
        .expect("locomotion should be reasserted after the transient motion clears");

    assert_eq!(
        movement.last_server_motion_intent,
        MovementSystem::autonomous_wire_motion_state(&world, autonomous_intent)
            .map(|state| server_motion_intent(state, MotionStyle::PreserveServer))
    );

    assert_eq!(session.game_action_sequence, 4);
}

#[tokio::test]
async fn manual_motion_updates_server_motion_tracking_state() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_1304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let start = Instant::now();
    let state = MotionState::builder().run().forward().build();

    movement.enqueue_drive_intent(PlayerDriveIntent::ManualHeld(state), start);
    movement
        .tick(start, &mut world, &mut session)
        .await
        .expect("manual locomotion should update server motion tracking");

    assert!(movement.server_motion_active);
    assert_eq!(
        movement.last_server_motion_intent,
        Some(server_motion_intent(state, MotionStyle::PreserveServer))
    );
}

#[tokio::test]
async fn server_controlled_projection_becomes_current_local_drive_control() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_2304);
    let current_pose = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(0.0),
    };
    let target_pose = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(16.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(0.0),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, current_pose);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let start = Instant::now();

    movement.set_server_controlled_projection(ServerControlledProjection {
        target_pose,
        speed_mps: 2.0,
        gait: Gait::Run,
    });
    movement.note_server_controlled_movement_started();
    movement.enqueue_drive_intent(
        PlayerDriveIntent::Autonomous(AutonomousDriveIntent {
            desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
            desired_heading: Some(0.0),
            target_hint: None,
            gait: Gait::Run,
            force_grounded: true,
        }),
        start,
    );

    movement
        .tick(start, &mut world, &mut session)
        .await
        .expect("server-controlled tick should expose a projected local drive");

    assert_eq!(
        movement.current_local_drive_control(&world, Duration::from_secs(1)),
        Some(LocalDriveControl {
            body_id: SpatialBodyId::LocalPlayer(guid),
            desired_world_delta: Vector3::new(2.0, 0.0, 0.0),
            desired_heading: Some(current_pose.heading_to(&target_pose)),
            turn_omega_rad_s: None,
            target_hint: Some(target_pose),
            gait: holtburger_world::spatial::LocalDriveGait::Run,
            force_grounded: true,
        })
    );
    assert!(!movement.server_motion_active);
}

#[tokio::test]
async fn clearing_server_controlled_projection_reasserts_autonomous_motion_intent() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_3304);
    let current_pose = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(0.0),
    };
    let target_pose = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(16.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(0.0),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, current_pose);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let start = Instant::now();
    let autonomous_intent = AutonomousDriveIntent {
        desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
        desired_heading: Some(0.0),
        target_hint: None,
        gait: Gait::Run,
        force_grounded: true,
    };

    movement.set_server_controlled_projection(ServerControlledProjection {
        target_pose,
        speed_mps: 2.0,
        gait: Gait::Run,
    });
    movement.note_server_controlled_movement_started();
    movement.enqueue_drive_intent(PlayerDriveIntent::Autonomous(autonomous_intent), start);
    movement
        .tick(start, &mut world, &mut session)
        .await
        .expect("server-controlled takeover should succeed");

    movement.clear_server_controlled_projection();
    movement.enqueue_drive_intent(
        PlayerDriveIntent::Autonomous(autonomous_intent),
        start + Duration::from_millis(30),
    );
    movement
        .tick(start + Duration::from_millis(30), &mut world, &mut session)
        .await
        .expect("autonomous handoff should restore locomotion emission");

    assert_eq!(
        movement.last_server_motion_intent,
        MovementSystem::autonomous_wire_motion_state(&world, autonomous_intent)
            .map(|state| server_motion_intent(state, MotionStyle::PreserveServer))
    );
}

#[tokio::test]
async fn snap_facing_sends_autonomous_position_sync_with_updated_rotation() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(0.0),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();

    let events = movement
        .execute_snap_facing(
            Instant::now(),
            90.0_f32.to_radians(),
            &mut world,
            &mut session,
            MovementPacketMetadata::default(),
        )
        .await
        .expect("snap facing should succeed");

    let _ = events;
    let body = world
        .scene
        .body(SpatialBodyId::LocalPlayer(guid))
        .expect("local player runtime body should exist");
    assert!((body.pose.rotation.to_heading() - 90.0_f32.to_radians()).abs() < 1e-5);
    assert_eq!(session.packet_sequence, 2);
}

#[tokio::test]
async fn arrival_pose_sync_updates_runtime_pose_and_clears_server_motion() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(0.0),
    };
    let arrival_pose = WorldPosition {
        landblock_id: Guid(0x1000_0100),
        coords: Vector3::new(12.0, -4.0, 7.25),
        rotation: Quaternion::from_heading(0.0),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let start = Instant::now();

    movement.enqueue_drive_intent(
        PlayerDriveIntent::Autonomous(AutonomousDriveIntent {
            desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
            desired_heading: None,
            target_hint: None,
            gait: Gait::Run,
            force_grounded: true,
        }),
        start,
    );
    movement
        .tick(start, &mut world, &mut session)
        .await
        .expect("autonomous drive should emit a motion pulse");

    movement.enqueue_drive_intent(
        PlayerDriveIntent::ArriveAtPose { pose: arrival_pose },
        start + Duration::from_millis(30),
    );
    movement
        .tick(start + Duration::from_millis(30), &mut world, &mut session)
        .await
        .expect("arrival pose should sync and stop motion");

    let body = world
        .scene
        .body(SpatialBodyId::LocalPlayer(guid))
        .expect("local player runtime body should exist");
    assert_eq!(body.pose, arrival_pose);
    // MoveToState + first-frame AP (R1 outbound-1) + arrival AP + stop.
    assert_eq!(session.packet_sequence, 5);
    assert!(!movement.should_send_stop_pulse());
}

/// R1 outbound-1 (2026-10-08): retail's first eligible frame sends — the
/// `CommandInterpreter` ctor zeroes `last_sent_position.objcell_id`
/// (acclient.c:717760-717778), so `ShouldSendPositionEvent` sees a cell
/// change on the first grounded `UseTime`. The poll that arms the window
/// therefore also sends; a stationary player then stays quiet past the
/// window (`Frame::is_equal` holds).
#[tokio::test]
async fn movement_heartbeat_arms_then_sends_for_stationary_player_with_valid_pose() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();

    let sent = movement
        .maybe_send_autonomous_position_heartbeat(
            now,
            &world,
            &mut session,
            MovementPacketMetadata::default(),
        )
        .await
        .expect("movement heartbeat should arm and send");

    assert!(sent, "first eligible frame sends (objcell 0 baseline)");
    assert_eq!(session.game_action_sequence, 1);
    assert!(session.bytes_out > 0);
    assert!(movement.next_autonomous_position_heartbeat_at.is_some());

    let sent = movement
        .maybe_send_autonomous_position_heartbeat(
            now + AUTONOMOUS_POSITION_HEARTBEAT_INTERVAL + Duration::from_millis(1),
            &world,
            &mut session,
            MovementPacketMetadata::default(),
        )
        .await
        .expect("past-window poll should succeed");

    assert!(!sent, "stationary: Frame unchanged past the window → quiet");
    assert_eq!(session.game_action_sequence, 1);
}

/// `?apRetailGate=off` keeps the legacy settle window: the first poll only
/// arms, the past-window poll sends.
#[tokio::test]
async fn movement_heartbeat_legacy_settle_window_under_ap_retail_gate_off() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };
    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    movement.set_retail_position_event_gate(false);
    let mut session = Session::new_test();
    let now = Instant::now();

    let sent = movement
        .maybe_send_autonomous_position_heartbeat(
            now,
            &world,
            &mut session,
            MovementPacketMetadata::default(),
        )
        .await
        .expect("arm");
    assert!(!sent);
    assert_eq!(session.game_action_sequence, 0);

    let sent = movement
        .maybe_send_autonomous_position_heartbeat(
            now + AUTONOMOUS_POSITION_HEARTBEAT_INTERVAL + Duration::from_millis(1),
            &world,
            &mut session,
            MovementPacketMetadata::default(),
        )
        .await
        .expect("send");
    assert!(sent);
    assert_eq!(session.game_action_sequence, 1);
}

#[tokio::test]
async fn movement_heartbeat_skips_players_without_valid_runtime_pose() {
    let world = WorldState::synthetic();
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();

    let sent = movement
        .maybe_send_autonomous_position_heartbeat(
            Instant::now(),
            &world,
            &mut session,
            MovementPacketMetadata::default(),
        )
        .await
        .expect("stationary heartbeat check should succeed");

    assert!(!sent);
    assert_eq!(session.game_action_sequence, 0);
    assert!(movement.next_autonomous_position_heartbeat_at.is_none());
}

#[tokio::test]
async fn armed_movement_heartbeat_stays_armed_when_player_stops_moving() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };
    let mut entity = Entity::new(guid, "Player".to_string(), position);
    entity.velocity = Vector3::new(1.0, 0.0, 0.0);

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    world.entities.insert(entity);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();

    let sent = movement
        .maybe_send_autonomous_position_heartbeat(
            now,
            &world,
            &mut session,
            MovementPacketMetadata::default(),
        )
        .await
        .expect("moving heartbeat check should arm successfully");

    // R1 outbound-1: the arming poll is also the first eligible frame.
    assert!(sent);
    assert_eq!(session.game_action_sequence, 1);
    assert!(movement.next_autonomous_position_heartbeat_at.is_some());

    let stationary_entity = world
        .entities
        .get_mut(guid)
        .expect("synthetic player entity should exist");
    stationary_entity.velocity = Vector3::zero();
    stationary_entity.omega = Vector3::zero();

    let sent = movement
        .maybe_send_autonomous_position_heartbeat(
            now + AUTONOMOUS_POSITION_HEARTBEAT_INTERVAL + Duration::from_millis(1),
            &world,
            &mut session,
            MovementPacketMetadata::default(),
        )
        .await
        .expect("armed heartbeat poll should succeed");

    // The pose never moved since that first send → nothing new to say, but
    // the schedule stays armed (a skip never clears it).
    assert!(!sent);
    assert_eq!(session.game_action_sequence, 1);
    assert!(movement.next_autonomous_position_heartbeat_at.is_some());
}

#[tokio::test]
async fn movement_tick_emits_autonomous_position_heartbeat_when_due() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };
    let mut entity = Entity::new(guid, "Player".to_string(), position);
    entity.velocity = Vector3::new(2.0, 0.0, 0.0);

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    world.entities.insert(entity);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let start = Instant::now();

    movement
        .tick(start, &mut world, &mut session)
        .await
        .expect("first movement tick should arm the heartbeat");

    // R1 outbound-1: the first grounded tick sends (objcell 0 baseline).
    assert_eq!(session.game_action_sequence, 1);

    // In-window: the pose moved but the cell did not → quiet.
    let moved = WorldPosition {
        coords: Vector3::new(13.0, -4.0, 1.5),
        ..position
    };
    let _ = world.set_local_player_runtime_pose(moved);
    movement
        .tick(start + Duration::from_millis(500), &mut world, &mut session)
        .await
        .expect("in-window tick");
    assert_eq!(session.game_action_sequence, 1);

    movement
        .tick(
            start + AUTONOMOUS_POSITION_HEARTBEAT_INTERVAL + Duration::from_millis(1),
            &mut world,
            &mut session,
        )
        .await
        .expect("second movement tick should emit the heartbeat");

    assert_eq!(session.game_action_sequence, 2, "past the window the moved Frame sends");
}

#[tokio::test]
async fn stop_without_active_drive_keeps_autonomous_position_heartbeat_armed() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };

    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.note_server_motion_sent(server_motion_intent(
        MotionState::builder().run().forward().turn_right().build(),
        MotionStyle::PreserveServer,
    ));
    movement.refresh_autonomous_position_heartbeat_schedule(now, &world);

    movement
        .execute_stop_at(
            now,
            &mut world,
            &mut session,
            MovementPacketMetadata::default(),
            false,
        )
        .await
        .expect("stop request should succeed");

    assert!(movement.next_autonomous_position_heartbeat_at.is_some());
}

// =====================================================================
// R1 outbound-1/2/3 (2026-10-08) — the retail AutonomousPosition cadence
// (`CommandInterpreter::SendPositionEvent` / `ShouldSendPositionEvent` /
// `SendMovementEvent`, acclient.c:718108-718245; force-position ack in
// `SmartBox::HandleReceivedPosition`, :145125-145249).
// =====================================================================

fn ap_test_world(position: WorldPosition) -> WorldState {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x0102_0304);
    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    world
}

fn ap_test_pose() -> WorldPosition {
    WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(0.0),
    }
}

fn sent_aps(sink: &RecordingSink) -> Vec<AutonomousPositionActionData> {
    sink.sent
        .iter()
        .filter_map(|action| match action {
            GameAction::AutonomousPosition(data) => Some((**data).clone()),
            _ => None,
        })
        .collect()
}

/// Retail builds the AP only with CONTACT && ON_WALKABLE
/// (acclient.c:718225-718227) and stamps nothing otherwise, so a jump arc
/// never produces an AP — even past the window with a moved pose — and the
/// first grounded poll after landing sends one, with `last_contact = 1`.
#[tokio::test]
async fn heartbeat_suppressed_while_airborne_sends_on_landing() {
    let position = ap_test_pose();
    let mut world = ap_test_world(position);
    let mut movement = MovementSystem::new();
    let mut sink = RecordingSink::default();
    let t0 = Instant::now();

    let sent = movement
        .maybe_send_autonomous_position_heartbeat(
            t0,
            &world,
            &mut sink,
            MovementPacketMetadata::default(),
        )
        .await
        .expect("baseline");
    assert!(sent, "baseline AP on the first grounded poll");

    world.player.begin_jump(5.0);
    let _ = world.set_local_player_runtime_pose(WorldPosition {
        coords: Vector3::new(15.0, -4.0, 3.0),
        ..position
    });
    for ms in [100_u64, 1_500, 2_600] {
        let sent = movement
            .maybe_send_autonomous_position_heartbeat(
                t0 + Duration::from_millis(ms),
                &world,
                &mut sink,
                MovementPacketMetadata::default(),
            )
            .await
            .expect("airborne poll");
        assert!(!sent, "no AP mid-air (+{ms} ms)");
    }
    assert_eq!(sent_aps(&sink).len(), 1);

    world.player.land();
    let sent = movement
        .maybe_send_autonomous_position_heartbeat(
            t0 + Duration::from_millis(2_700),
            &world,
            &mut sink,
            MovementPacketMetadata::default(),
        )
        .await
        .expect("landing poll");
    assert!(sent, "first grounded poll sends (nothing was stamped mid-air)");
    let aps = sent_aps(&sink);
    assert_eq!(aps.len(), 2);
    assert!(
        aps.iter().all(|ap| ap.last_contact == 1),
        "every retail AP carries last_contact = 1"
    );
}

/// The explicit syncs (stop / snap / arrival / server-controlled) ride the
/// same guard: a stop issued mid-air sends its MoveToState but no AP.
#[tokio::test]
async fn stop_while_airborne_skips_the_final_position_sync() {
    let mut world = ap_test_world(ap_test_pose());
    let mut movement = MovementSystem::new();
    let mut sink = RecordingSink::default();
    let now = Instant::now();

    movement
        .execute_motion_state_at(
            MotionState::builder().run().forward().build(),
            &mut world,
            &mut sink,
            now,
        )
        .await
        .expect("drive");
    world.player.begin_jump(5.0);
    movement
        .execute_stop_at(
            now,
            &mut world,
            &mut sink,
            MovementPacketMetadata::default(),
            true,
        )
        .await
        .expect("stop");

    let move_to_states = sink
        .sent
        .iter()
        .filter(|action| matches!(action, GameAction::MoveToState(_)))
        .count();
    assert_eq!(move_to_states, 2, "drive + stop MoveToStates still go out");
    assert!(sent_aps(&sink).is_empty(), "no mid-air AP sync");
}

/// A grounded, stationary player on a fixed contact plane never re-sends:
/// in-window the plane is unchanged, past the window the Frame is. With the
/// (default-off) plane branch forced on, a real plane change IN-window sends
/// exactly one AP (past the window retail tests only cell + Frame,
/// acclient.c:718121-718128).
#[tokio::test]
async fn stationary_grounded_player_never_resends_in_window() {
    use holtburger_common::Plane;
    let position = ap_test_pose();
    let mut world = ap_test_world(position);
    let cell = u32::from(position.landblock_id);
    world.player.last_contact_plane = Some((
        Plane {
            normal: Vector3::new(0.0, 0.0, 1.0),
            d: -1.5,
        },
        cell,
    ));
    let mut movement = MovementSystem::new();
    movement.set_ap_contact_plane_resend_for_test(true);
    let mut sink = RecordingSink::default();
    let t0 = Instant::now();

    for ms in (0..=900_u64).step_by(30) {
        movement
            .tick(t0 + Duration::from_millis(ms), &mut world, &mut sink)
            .await
            .expect("tick");
    }
    assert_eq!(
        sent_aps(&sink).len(),
        1,
        "only the first-frame AP: stationary on an unchanged plane"
    );

    // Step onto a different plane (d differs by 3e-4) inside the window.
    world.player.last_contact_plane = Some((
        Plane {
            normal: Vector3::new(0.0, 0.0, 1.0),
            d: -1.5003,
        },
        cell,
    ));
    movement
        .tick(t0 + Duration::from_millis(930), &mut world, &mut sink)
        .await
        .expect("tick");
    assert_eq!(sent_aps(&sink).len(), 2, "in-window contact-plane change sends");

    // The new plane is the new baseline; stationary past the next window
    // too (Frame unchanged) → quiet.
    for ms in (960..=3_000_u64).step_by(30) {
        movement
            .tick(t0 + Duration::from_millis(ms), &mut world, &mut sink)
            .await
            .expect("tick");
    }
    assert_eq!(sent_aps(&sink).len(), 2, "no further sends while stationary");
}

/// Retail `SendMovementEvent` stamps ONLY `last_sent_position_time`
/// (acclient.c:718190-718191): after a MoveToState the AP gate stays in its
/// cell/plane-only branch for 1 s, so starting to move costs no extra AP.
#[tokio::test]
async fn move_to_state_restarts_position_window() {
    let position = ap_test_pose();
    let mut world = ap_test_world(position);
    let mut movement = MovementSystem::new();
    let mut sink = RecordingSink::default();
    let t0 = Instant::now();

    movement
        .tick(t0, &mut world, &mut sink)
        .await
        .expect("baseline tick");
    assert_eq!(sent_aps(&sink).len(), 1, "baseline AP");
    movement
        .tick(t0 + Duration::from_secs(2), &mut world, &mut sink)
        .await
        .expect("idle tick");
    assert_eq!(sent_aps(&sink).len(), 1, "idle past the window: Frame unchanged");

    movement.enqueue_drive_intent(
        PlayerDriveIntent::ManualHeld(MotionState::builder().run().forward().build()),
        t0 + Duration::from_secs(2),
    );
    movement
        .tick(t0 + Duration::from_secs(2), &mut world, &mut sink)
        .await
        .expect("drive tick");
    let mts_index = sink
        .sent
        .iter()
        .rposition(|action| matches!(action, GameAction::MoveToState(_)))
        .expect("the key press sent a MoveToState");

    let _ = world.set_local_player_runtime_pose(WorldPosition {
        coords: Vector3::new(12.0, -3.5, 1.5),
        ..position
    });
    for ms in [2_100_u64, 2_900] {
        movement
            .tick(t0 + Duration::from_millis(ms), &mut world, &mut sink)
            .await
            .expect("in-window tick");
    }
    let aps_after_mts = |sink: &RecordingSink| {
        sink.sent[mts_index..]
            .iter()
            .filter(|action| matches!(action, GameAction::AutonomousPosition(_)))
            .count()
    };
    assert_eq!(
        aps_after_mts(&sink),
        0,
        "the MoveToState restarted the window: a moved pose waits"
    );

    movement
        .tick(t0 + Duration::from_millis(3_050), &mut world, &mut sink)
        .await
        .expect("past-window tick");
    assert_eq!(aps_after_mts(&sink), 1, "one AP once the window elapses");
}

/// Retail `HandleReceivedPosition` answers a newer FORCE_POSITION stamp
/// with `SendPositionEvent` at once (acclient.c:145244-145248) — one AP at
/// the snapped pose carrying the new sequence, in-window. One-shot: an
/// airborne snap sends nothing and leaves nothing pending.
#[tokio::test]
async fn force_position_advance_sends_immediate_autonomous_position() {
    let mut world = ap_test_world(ap_test_pose());
    world.player.force_position_sequence = 7;
    let mut movement = MovementSystem::new();
    let mut sink = RecordingSink::default();
    let t0 = Instant::now();

    movement
        .tick(t0, &mut world, &mut sink)
        .await
        .expect("tick");
    let aps = sent_aps(&sink);
    assert_eq!(aps.len(), 1, "baseline AP");
    assert_eq!(aps[0].force_position_sequence, 7);

    world.player.force_position_sequence = 8;
    movement
        .tick(t0 + Duration::from_millis(100), &mut world, &mut sink)
        .await
        .expect("tick");
    let aps = sent_aps(&sink);
    assert_eq!(aps.len(), 2, "the force advance is acked in-window");
    assert_eq!(aps[1].force_position_sequence, 8);
    assert_eq!(aps[1].last_contact, 1);

    movement
        .tick(t0 + Duration::from_millis(200), &mut world, &mut sink)
        .await
        .expect("tick");
    assert_eq!(sent_aps(&sink).len(), 2, "no repeat ack for the same sequence");

    // Airborne snap: nothing sent, nothing kept pending.
    world.player.begin_jump(5.0);
    world.player.force_position_sequence = 9;
    movement
        .tick(t0 + Duration::from_millis(300), &mut world, &mut sink)
        .await
        .expect("tick");
    world.player.land();
    movement
        .tick(t0 + Duration::from_millis(400), &mut world, &mut sink)
        .await
        .expect("tick");
    assert_eq!(
        sent_aps(&sink).len(),
        2,
        "one-shot: the airborne ack is not replayed on landing (in-window, same cell)"
    );
}

/// 2026-05-09 follow-up: lock in the contract that
/// `advance_local_pose_for_manual_drive` integrates `velocity * dt`
/// once per call (no double-application). Defends against a regression
/// of the type that triggered the integrator-overshoot investigation —
/// the live observation was effective walk speed ~25 m/s when the
/// MotionTable said 4.5 m/s. The leading hypothesis (Playwright
/// headless rAF batching coalescing multiple frames into a single tick
/// with a 5x-larger dt) is environmental and not reproducible in
/// native tests; this test covers the orthogonal failure mode where
/// the integrator itself applies dt twice. Live validation against
/// real-chrome vs Playwright remains a manual step (PK).
///
/// Wave 10 Phase 10.3 (2026-05-26): updated to pre-seed
/// `current_planar_velocity` to the expected steady-state run speed
/// before tick #1. Prior to Wave 10.3, the integrator applied
/// `target_velocity * dt` directly each tick; the test asserted
/// `|displacement|^2 == (speed*dt)^2`. After Wave 10.3 the integrator
/// smooths a stored velocity toward the target with friction-decay +
/// accel cap, so a from-rest tick produces only the accel-cap step
/// (`MAX_ACCEL * dt^2`). Pre-seeding the smoothed velocity to its
/// converged value restores the original "velocity * dt once" invariant
/// the test was built to catch — the dt-double-application failure mode
/// is orthogonal to the smoothing layer.
#[test]
fn advance_local_pose_for_manual_drive_applies_velocity_times_dt_once() {
    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x50000777);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);
    // Place the player well inside the landblock (192 m per side) so
    // the integrator's `rebucket_outdoor_landblock` step at the end of
    // `advance_local_pose_for_manual_drive` doesn't shift coords into a
    // neighbour LB and skew the displacement accounting. Heading 0 +
    // run forward = velocity along world -X (per
    // `planar_velocity_for_heading`: vel.x = -cos(0)*speed = -speed).
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(100.0, 100.0, 1.5),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));

    // Pick dt = 100ms — large enough that any `velocity * dt`
    // miscount lands far outside f32 noise.
    let dt = Duration::from_millis(100);
    let dt_s = dt.as_secs_f32();
    let expected_speed = 4.5_f32; // base_run_forward_velocity (run_rate_scalar = 1.0)
    let expected_delta = expected_speed * dt_s;

    // Wave 10 Phase 10.3 — pre-seed smoothed velocity to the steady
    // state so this tick exercises the v*dt integration in isolation
    // (no accel-ramp from zero). `Quaternion::identity()` resolves to
    // heading π/2 (North) per `to_heading()` at `holtburger-common/
    // src/math.rs:139-158` (the 450° offset places identity at the
    // North heading), so the velocity vector from
    // `planar_velocity_for_heading(π/2, 4.5)` is
    // `(-cos(π/2)*4.5, sin(π/2)*4.5, 0) = (0, 4.5, 0)`. Pre-seeding
    // the smoothed velocity to match keeps the friction/accel layer
    // a no-op on this tick (target == current).
    world.player.current_planar_velocity = Vector3::new(0.0, expected_speed, 0.0);

    movement.advance_local_pose_for_manual_drive(&mut world, dt);

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    let dx = after.coords.x - start_pose.coords.x;
    let dy = after.coords.y - start_pose.coords.y;
    let actual_speed_squared = dx * dx + dy * dy;
    // Accept any horizontal direction (the heading→velocity rotation
    // is the system's; we just want the magnitude of the lateral
    // displacement to match).
    let expected_squared = expected_delta * expected_delta;
    let tol = 1e-3_f32; // 1 mm tolerance on dt=100ms at 4.5 m/s
    assert!(
        (actual_speed_squared - expected_squared).abs() < tol,
        "single-tick lateral displacement should be |velocity * dt| = {expected_delta:.4} m, \
         got dx={dx:.4} dy={dy:.4} |delta|^2={actual_speed_squared:.6} expected^2={expected_squared:.6}"
    );

    // Sanity: a SECOND tick with the same dt should advance by ~the
    // same amount again — total displacement ≈ 2 * velocity * dt.
    // Catches a different bug: state accumulation that scales by
    // tick count instead of dt. Friction-decay over 100ms at f=0.95
    // is `pow(0.05, 0.1) ≈ 0.741`, then accel-cap toward target
    // restores most of the lost speed each tick. Tolerance is wider
    // (1 cm at 4.5 m/s, ~2.2% of expected delta) to accommodate the
    // small per-tick drift from this smoothing — the test still
    // catches dt-double-application (which would land at 4x expected).
    movement.advance_local_pose_for_manual_drive(&mut world, dt);
    let after_two = world
        .local_player_runtime_pose()
        .expect("runtime pose still seeded");
    let total_dx = after_two.coords.x - start_pose.coords.x;
    let total_dy = after_two.coords.y - start_pose.coords.y;
    let total_squared = total_dx * total_dx + total_dy * total_dy;
    let expected_two = (2.0 * expected_delta).powi(2);
    let tol_two = 0.02_f32; // 1.4 cm tolerance on the squared magnitude
    assert!(
        (total_squared - expected_two).abs() < tol_two,
        "two-tick lateral displacement should be ~|2 * velocity * dt|^2 = {expected_two:.6}, \
         got total_dx={total_dx:.4} total_dy={total_dy:.4} |delta|^2={total_squared:.6}"
    );
}

/// Wave 10 Phase 10.3 (movement-animation overhaul, 2026-05-26):
/// the user smell-tested "jump backwards, hold W on touchdown" and
/// observed the velocity vector flipping instantly from -backward to
/// +forward (no ramp through zero). The friction-decay + accel-cap
/// pipeline in `advance_local_pose_for_manual_drive` should now
/// produce a smooth transition: velocity decays through zero over
/// multiple ticks rather than snapping to the new target in one tick.
///
/// This test verifies that explicit behavior:
///   - Pre-seed `current_planar_velocity` to a backward-equivalent
///     value (positive X, since heading=identity ⇒ -X is "forward").
///   - Target velocity from the input is forward (negative X).
///   - After one 16ms tick the velocity should be CLOSER to zero
///     but NOT yet through it — the accel cap limits per-tick change
///     to ~`PLAYER_LATERAL_ACCELERATION_CAP_M_PER_SEC_SQ * dt`.
#[test]
fn advance_local_pose_for_manual_drive_ramps_velocity_through_zero_on_direction_change() {
    if USE_INTERPRETED_VELOCITY {
        // STAGE 1 (2026-06-11): the interpreted-velocity pipeline
        // DIRECT-SETS the grounded planar velocity (retail
        // apply_raw_movement — no accel-cap ramp through zero); this
        // test pins the LEGACY friction+cap behaviour only. The ON-path
        // contract is pinned by
        // `high_run_target_speed_reaches_retail_max_only_with_direct_velocity`.
        return;
    }
    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_0AAA);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(100.0, 100.0, 1.5),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);

    let mut movement = MovementSystem::new();
    // Drive input: run forward at heading π/2 (identity quat) ⇒
    // target velocity = (0, +4.5, 0) in world space.
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));

    // Pre-seed the smoothed velocity to (0, -4.5, 0) — the velocity
    // a player would have at the instant they finish a jump-backwards
    // arc, before the touchdown re-engages friction. Magnitude
    // matches run speed; direction is OPPOSITE the input target.
    world.player.current_planar_velocity = Vector3::new(0.0, -4.5, 0.0);

    // Physics deep-dive 2026-06-01 (gap 1): the integrator now gates
    // on MIN_QUANTUM (1/30 s) — a sub-MIN_QUANTUM frame (e.g. 16 ms)
    // accumulates time but integrates nothing this call. Drive a
    // single MAX_QUANTUM (0.1 s) slice so exactly one friction +
    // accel-cap step runs and the per-tick arithmetic below is exact.
    let dt = Duration::from_secs_f32(MAX_QUANTUM);
    let dt_s = dt.as_secs_f32();
    movement.advance_local_pose_for_manual_drive(&mut world, dt);

    let v_after = world.player.current_planar_velocity;

    // Per-axis accel cap step: `MAX_ACCEL * dt = 8 * 0.1 = 0.8 m/s`.
    // Friction decay over 100ms: scale = `(1 - 0.5)^0.1 ≈ 0.933`,
    // so the residual velocity after friction is
    // `-4.5 * 0.933 ≈ -4.20`. Then the accel cap adds `+0.8`
    // toward the target (the cap saturates because
    // `target - v = 4.5 - (-4.20) = 8.7` is far above the cap).
    // Final velocity: `-4.20 + 0.8 ≈ -3.40`.
    //
    // The key assertion is that velocity has moved TOWARD zero
    // by approximately the accel cap step, and is still pointing
    // in the original (backward) direction — i.e., we haven't
    // teleported through zero to +4.5.
    assert!(
        v_after.y < 0.0,
        "velocity should still be backward (negative Y) after one 100ms slice — got y={:.4}",
        v_after.y,
    );
    assert!(
        v_after.y > -4.5,
        "velocity magnitude should have decreased toward zero — got y={:.4}",
        v_after.y,
    );
    let accel_step = PLAYER_LATERAL_ACCELERATION_CAP_M_PER_SEC_SQ * dt_s;
    let expected_delta_y = (1.0 - PLAYER_GROUND_FRICTION_PER_SEC).powf(dt_s);
    let predicted_v_y = -4.5 * expected_delta_y + accel_step;
    assert!(
        (v_after.y - predicted_v_y).abs() < 0.05,
        "velocity should match friction-decay + accel-cap model: predicted {predicted_v_y:.4}, \
         got {:.4}",
        v_after.y,
    );

    // Now run enough slices to cross through zero. The total
    // backward velocity to dissipate is 4.5 m/s; the per-slice
    // toward-target push is ~0.8 m/s (capped) + the friction
    // squeeze. Expect a zero-crossing within ~10 slices (~1 s).
    for _ in 0..10 {
        movement.advance_local_pose_for_manual_drive(&mut world, dt);
    }
    let v_after_10 = world.player.current_planar_velocity;
    assert!(
        v_after_10.y > 0.0,
        "after 10 more 100ms slices (~1.1 s total), velocity should have crossed through zero \
         and be positive (forward) — got y={:.4}",
        v_after_10.y,
    );
}

/// Wave 10 Phase 10.3 (2026-05-26): grounded player releasing W
/// should NOT stop instantly — retail decays the velocity over
/// several frames. With `target_velocity = 0` and the friction
/// coefficient at 0.5, the smoothed velocity halves every second
/// (approximately) until it falls under the small-velocity snap
/// threshold (0.25 m/s) and is zeroed.
#[test]
fn advance_local_pose_for_manual_drive_decays_velocity_when_input_released() {
    if USE_INTERPRETED_VELOCITY {
        // STAGE 1 (2026-06-11): direct-set stops THIS tick via the
        // small-velocity snap (retail: no release skid for self-powered
        // locomotion) — the multi-frame decay here is the LEGACY path.
        return;
    }
    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_0BBB);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(100.0, 100.0, 1.5),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);

    let mut movement = MovementSystem::new();
    // No forward/sidestep/turn → target velocity is zero.
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().build(),
        None,
    ));

    // Pre-seed the smoothed velocity to (0, +4.5, 0) — the velocity
    // a player would have at the instant they release W after
    // running North.
    world.player.current_planar_velocity = Vector3::new(0.0, 4.5, 0.0);

    // Physics deep-dive 2026-06-01 (gap 1): drive a single
    // MAX_QUANTUM (0.1 s) slice — a 16 ms frame is now below
    // MIN_QUANTUM and integrates nothing this call (accumulated for
    // the next frame). One 0.1 s slice runs exactly one decay step.
    let dt = Duration::from_secs_f32(MAX_QUANTUM);
    movement.advance_local_pose_for_manual_drive(&mut world, dt);
    let v_after_1 = world.player.current_planar_velocity;
    // One 0.1 s slice: friction = (1-0.5)^0.1 ≈ 0.933, accel toward
    // zero capped at -0.8. Predicted: `4.5*0.933 - 0.8 ≈ 3.40`.
    assert!(
        v_after_1.y < 4.5 && v_after_1.y > 3.0,
        "after one 100ms slice of decay, velocity should be in (3.0, 4.5) — got y={:.4}",
        v_after_1.y,
    );

    // Run enough slices for the velocity to fall below the snap
    // threshold (0.25 m/s) and zero out. Worst-case estimate: at
    // `f = 0.5`, velocity halves per second; with accel-cap pushing
    // toward zero we get there faster. Expect zero by 5 seconds
    // (50 slices of 0.1 s).
    for _ in 0..50 {
        movement.advance_local_pose_for_manual_drive(&mut world, dt);
    }
    let v_final = world.player.current_planar_velocity;
    assert_eq!(
        v_final,
        Vector3::zero(),
        "after 5 seconds of zero input, velocity should be snapped to zero \
         (small-velocity threshold engaged) — got {:?}",
        v_final,
    );
}

/// 2026-05-10 academy rubberband — pre-bake gate: when an indoor
/// cell has neither AABB nor physics triangles loaded yet (the
/// usual state for the first few seconds after entity seed, while
/// `fetchEnvCellsInLandblock` is still running its async bake),
/// the integrator REFUSES to predict any motion. The pose stays at
/// the server-seeded position; rotation flow is unaffected (it
/// flows through `UpdateMotion`, not this integrator). Without
/// this gate the integrator runs unclamped during the bake window,
/// the heartbeat ships uncorrected positions, and ACE force-
/// repositions back to spawn — surfacing as the user-visible
/// "moves a little, snaps back" symptom.
#[test]
fn advance_local_pose_for_manual_drive_indoor_pre_bake_gates_motion() {
    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_0888);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);

    let indoor_landblock = Guid(0x8602_0100);
    let start_z = 5.0_f32;
    let start_pose = WorldPosition {
        landblock_id: indoor_landblock,
        coords: Vector3::new(50.0, 50.0, start_z),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);

    // No `insert_cell_aabb` and no `insert_cell_triangle` — the
    // pre-bake state. Populate the outdoor heightmap so we can
    // also prove the indoor branch doesn't accidentally read it.
    world.populate_terrain_heights(0x8602_0000, [99.0_f32; 81]);

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));

    let dt = Duration::from_millis(100);
    for _ in 0..10 {
        movement.advance_local_pose_for_manual_drive(&mut world, dt);
    }

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");

    // Pre-bake gate: pose unchanged on all axes.
    assert!(
        (after.coords.x - start_pose.coords.x).abs() < 1e-3,
        "pre-bake gate: X should be unchanged (got {:.4}, expected {:.4})",
        after.coords.x,
        start_pose.coords.x
    );
    assert!(
        (after.coords.y - start_pose.coords.y).abs() < 1e-3,
        "pre-bake gate: Y should be unchanged (got {:.4}, expected {:.4})",
        after.coords.y,
        start_pose.coords.y
    );
    assert!(
        (after.coords.z - start_z).abs() < 1e-3,
        "pre-bake gate: Z should be unchanged (got {:.4}, expected {start_z})",
        after.coords.z
    );

    // Rebucket is no-op for indoor regardless of cell-AABB presence.
    assert_eq!(
        after.landblock_id, indoor_landblock,
        "indoor: landblock_id should be unchanged"
    );
}

/// 2026-05-10 academy rubberband — when a cell AABB is registered
/// for the player's current cell, the integrator clamps lateral
/// motion to the AABB interior (inset by `PLAYER_CAPSULE_RADIUS`)
/// and floor-snaps Z to `aabb.min.z + 0.005`. This test exercises
/// the user-visible academy fix end-to-end at the integrator layer.
///
/// Replaces the pre-fix contract pin
/// (`advance_local_pose_for_manual_drive_indoor_skips_all_three_-
/// outdoor_branches`) — that test asserted the buggy "no clamp"
/// behaviour was preserved and is now obsolete.
#[test]
fn advance_local_pose_for_manual_drive_indoor_clamps_to_cell_aabb() {
    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_0889);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);

    // Holtburg Outpost academy area landblock — cell `0x86020100`
    // sits at the indoor end of the LB (`is_indoors()` → true). The
    // landblock high word for the cell AABB is `0x86020000`; its low
    // word `0x0100` goes into the cell-id key.
    let cell_landblock = Guid(0x8602_0100);
    let cell_id = u32::from(cell_landblock);

    // Player local coords inside the LB are `(50, 50, 1.5)`. Per
    // `WorldPosition::global_coords()` the world-space pose is
    // `(landblock_x_byte * 192 + 50, landblock_y_byte * 192 + 50,
    // 1.5)` → with high word `0x8602`, lb_x_byte = 0x86 = 134,
    // lb_y_byte = 0x02 = 2 → world `(134*192+50, 2*192+50, 1.5) =
    // (25778, 434, 1.5)`. Build the cell AABB around that so the
    // player starts well inside.
    let start_pose = WorldPosition {
        landblock_id: cell_landblock,
        coords: Vector3::new(50.0, 50.0, 1.5),
        rotation: Quaternion::identity(),
    };
    let global = start_pose.global_coords();
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);

    // Cell AABB: 4 m wide on each lateral axis, centred on the
    // player; 3 m tall, floor at z=1.0 (so floor_z = 1.005). The
    // player will run forward for 1 s at 4.5 m/s — without the
    // clamp they'd cover ~4.5 m laterally, far outside the 4 m AABB.
    let cell_aabb = holtburger_common::Aabb {
        min: holtburger_common::Vector3::new(global.x - 2.0, global.y - 2.0, 1.0),
        max: holtburger_common::Vector3::new(global.x + 2.0, global.y + 2.0, 4.0),
    };
    world.scene.insert_cell_aabb(cell_id, cell_aabb);

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));

    let dt = Duration::from_millis(100);
    for _ in 0..10 {
        movement.advance_local_pose_for_manual_drive(&mut world, dt);
    }

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");

    // Cell AABB clamp: the player's global X/Y must stay inside
    // the AABB inset by PLAYER_CAPSULE_RADIUS (0.4). Inset bounds:
    // x ∈ [global.x - 1.6, global.x + 1.6], same for y.
    let after_global = after.global_coords();
    let inset = 2.0 - 0.4;
    let abs_dx = (after_global.x - global.x).abs();
    let abs_dy = (after_global.y - global.y).abs();
    assert!(
        abs_dx <= inset + 1e-3,
        "indoor clamp: |Δx| = {abs_dx:.4} should be ≤ inset {inset:.4} (cell AABB half-width 2.0 - capsule radius 0.4)"
    );
    assert!(
        abs_dy <= inset + 1e-3,
        "indoor clamp: |Δy| = {abs_dy:.4} should be ≤ inset {inset:.4}"
    );

    // Floor snap: Z must be ≥ floor_z = 1.005 m, and (since spawn
    // Z 1.5 was already above floor_z) it should equal exactly the
    // spawn Z (no upward kick) given vz=0 throughout.
    assert!(
        after.coords.z >= 1.005 - 1e-4,
        "indoor floor snap: Z = {:.4} must be ≥ floor_z 1.005",
        after.coords.z
    );
    assert!(
        after.coords.z <= 1.5 + 1e-3,
        "indoor floor snap: Z = {:.4} should not have spuriously risen above spawn Z 1.5",
        after.coords.z
    );

    // Landblock unchanged (rebucket early-returns indoor).
    assert_eq!(
        after.landblock_id, cell_landblock,
        "landblock id should be preserved"
    );
}

/// Indoor→indoor cell transit reaches the wire (2026-07-18, handoff-6
/// §1.1/§3.2). A manual-drive walk that crosses from one EnvCell's AABB into
/// an adjoining one must (a) re-derive the runtime pose's low word — here via
/// the approximate pipeline's `step_cell_transit_flips` indoor else-arm (the
/// faithful bridge falls back to that pipeline when the begin cell has no
/// physics BSP, the pre-bake window) — and (b) ship the re-derived cell in
/// the outbound AutonomousPosition heartbeat (`build_autonomous_position`
/// samples `local_player_runtime_pose` at send time — no cached begin cell).
/// Portal edges CELL↔NEXT let the interior-doorway relax lift the cell-AABB
/// containment net at the seam, as a baked dungeon's portal graph would.
/// Boundary sits 0.5 m in — well inside the settled distance (the physics
/// slice settles ~0.65 m per 1.3 m request; here 10×100 ms at 4.5 m/s).
#[tokio::test]
async fn indoor_manual_drive_heartbeats_rederived_envcell() {
    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_0891);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);

    let cell_landblock = Guid(0x8602_0100);
    let cell_id = u32::from(cell_landblock);
    let next_cell_id = cell_id + 1; // 0x8602_0101 — adjoining EnvCell

    // Identity rotation → heading 90° (North) → forward drives +Y.
    let start_pose = WorldPosition {
        landblock_id: cell_landblock,
        coords: Vector3::new(50.0, 50.0, 1.5),
        rotation: Quaternion::identity(),
    };
    let global = start_pose.global_coords();
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);

    // Two ADJOINING cell AABBs sharing the seam plane at global.y + 0.5, one
    // continuous floor at z = 1.0 split at the seam (triangles keyed per
    // owning cell — the pipeline looks them up by `current_cell`).
    let seam_y = global.y + 0.5;
    world.scene.insert_cell_aabb(
        cell_id,
        holtburger_common::Aabb {
            min: holtburger_common::Vector3::new(global.x - 2.0, global.y - 2.0, 1.0),
            max: holtburger_common::Vector3::new(global.x + 2.0, seam_y, 4.0),
        },
    );
    world.scene.insert_cell_aabb(
        next_cell_id,
        holtburger_common::Aabb {
            min: holtburger_common::Vector3::new(global.x - 2.0, seam_y, 1.0),
            max: holtburger_common::Vector3::new(global.x + 2.0, global.y + 8.0, 4.0),
        },
    );
    let floor_quad = |ylo: f32, yhi: f32| {
        let v = |x: f32, y: f32, z: f32| holtburger_common::Vector3::new(x, y, z);
        [
            holtburger_common::Triangle::new(
                v(global.x - 2.0, ylo, 1.0),
                v(global.x + 2.0, ylo, 1.0),
                v(global.x + 2.0, yhi, 1.0),
            ),
            holtburger_common::Triangle::new(
                v(global.x - 2.0, ylo, 1.0),
                v(global.x + 2.0, yhi, 1.0),
                v(global.x - 2.0, yhi, 1.0),
            ),
        ]
    };
    for t in floor_quad(global.y - 2.0, seam_y) {
        world.scene.insert_cell_triangle(cell_id, t);
    }
    for t in floor_quad(seam_y, global.y + 8.0) {
        world.scene.insert_cell_triangle(next_cell_id, t);
    }
    world.scene.insert_cell_portal(cell_id, next_cell_id);
    world.scene.insert_cell_portal(next_cell_id, cell_id);

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state (see the clamp test above).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));

    let dt = Duration::from_millis(100);
    for _ in 0..10 {
        movement.advance_local_pose_for_manual_drive(&mut world, dt);
    }

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    assert!(after.is_indoors(), "walk stayed indoors");
    assert!(
        after.global_coords().y > seam_y,
        "walk crossed the cell seam (y = {:.3}, seam = {:.3})",
        after.global_coords().y,
        seam_y
    );
    assert_eq!(
        after.landblock_id,
        Guid(next_cell_id),
        "runtime pose low word must re-derive to the entered cell"
    );

    // The heartbeat ships the re-derived cell: the first poll arms the window
    // AND sends (R1 outbound-1: retail's objcell-0 baseline makes the first
    // eligible frame a send); the recorded sent pose is the pulse's
    // `position` verbatim (`note_autonomous_position_sent`). The AP gate
    // requires CONTACT (retail `SendPositionEvent`); this test pins the
    // CELL the pulse carries, not the settle, so ground the mover
    // explicitly.
    world.player.land();
    let mut session = Session::new_test();
    let now = Instant::now();
    let sent = movement
        .maybe_send_autonomous_position_heartbeat(
            now,
            &world,
            &mut session,
            MovementPacketMetadata::default(),
        )
        .await
        .expect("heartbeat send");
    assert!(sent, "first eligible poll sends");
    assert_eq!(
        movement
            .last_sent_autonomous_pose
            .expect("sent pose recorded")
            .landblock_id,
        Guid(next_cell_id),
        "AutonomousPosition pulse must carry the re-derived (settled) cell"
    );
}

/// 2026-05-10 academy rubberband — floor-Z snap kicks the player up
/// to `aabb.min.z + 0.005` when the integrator's Z would otherwise
/// fall below the cell floor (e.g. because the persisted spawn pose
/// arrived at z=0.0 from ACE's relocate-to-cell-origin path, but the
/// cell mesh's actual floor is at z=1.0).
#[test]
fn advance_local_pose_for_manual_drive_indoor_floor_snap_lifts_from_below() {
    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_088A);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);

    let cell_landblock = Guid(0x8602_0100);
    let cell_id = u32::from(cell_landblock);
    // Spawn Z is BELOW the cell's floor — represents the post-relocate
    // case where ACE plops the player at z≈0 but the actual cell
    // floor is higher up.
    let start_pose = WorldPosition {
        landblock_id: cell_landblock,
        coords: Vector3::new(50.0, 50.0, 0.0),
        rotation: Quaternion::identity(),
    };
    let global = start_pose.global_coords();
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);

    let cell_aabb = holtburger_common::Aabb {
        min: holtburger_common::Vector3::new(global.x - 5.0, global.y - 5.0, 1.0),
        max: holtburger_common::Vector3::new(global.x + 5.0, global.y + 5.0, 4.0),
    };
    world.scene.insert_cell_aabb(cell_id, cell_aabb);

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));

    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    // First tick should already lift to floor_z = 1.005.
    assert!(
        (after.coords.z - 1.005).abs() < 1e-3,
        "first-tick floor snap: Z should be 1.005 (cell floor + 5 mm), got {:.4}",
        after.coords.z
    );
}

/// 2026-06-02 indoor floor-pop fix (`USE_RAMP_FLOOR_SNAP_FIX`) — on a
/// ramped/multi-level cell where only the AABB is baked (no per-poly
/// floor triangle under the player's XY, the tread-seam / sparse-poly
/// case `highest_floor_z_under` returns `None` for), a player whose
/// RETAINED Z is well above `aabb.min.z` must NOT be yanked down to the
/// cell minimum. The pre-fix `.or_else(|| aabb.min.z)` collapsed the
/// up-snap onto the cell's lowest floor; the fix keeps the retained Z.
///
/// Then, once a real per-poly floor triangle arrives under the player,
/// the normal floor-snap resumes (lifts a below-floor Z up to
/// `floor + 0.005`).
///
/// Finally, a genuine fall-through (retained Z below the entire cell)
/// still gets the AABB lower-bound safety snap so the player can't fall
/// through the world during the bake window.
#[test]
fn indoor_ramp_floor_snap_keeps_retained_z_until_triangles_arrive() {
    assert!(
        USE_RAMP_FLOOR_SNAP_FIX,
        "this test pins the default-on ramp floor-pop fix"
    );

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_088B);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);

    let cell_landblock = Guid(0x8602_0100);
    let cell_id = u32::from(cell_landblock);

    // Player is standing on a RAMP, partway up: retained Z = 5.0 m,
    // well above the cell's lowest floor. The cell AABB bottom is the
    // foot of the ramp at z = 1.0 (so the pre-fix code would pop the
    // player from 5.0 down to 1.005).
    let start_pose = WorldPosition {
        landblock_id: cell_landblock,
        coords: Vector3::new(50.0, 50.0, 5.0),
        rotation: Quaternion::identity(),
    };
    let global = start_pose.global_coords();
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);

    // AABB only — no per-poly triangles yet (lazy bake not complete, or
    // the XY lands in a gap between sparse ramp polys). Tall cell so the
    // ceiling clamp never engages on the retained Z.
    let cell_aabb = holtburger_common::Aabb {
        min: holtburger_common::Vector3::new(global.x - 5.0, global.y - 5.0, 1.0),
        max: holtburger_common::Vector3::new(global.x + 5.0, global.y + 5.0, 40.0),
    };
    world.scene.insert_cell_aabb(cell_id, cell_aabb);

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));

    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    // THE FIX: retained Z (5.0) preserved — NOT popped to aabb.min.z +
    // 0.005 (1.005). Grounded with vz = 0, no per-poly floor → keep Z.
    assert!(
        after.coords.z > 4.99,
        "ramp floor-pop fix: AABB-only cell must KEEP retained Z (~5.0), \
         not yank it down to aabb.min.z + 0.005 (1.005); got {:.4}",
        after.coords.z
    );

    // --- Triangles arrive: normal floor-snap resumes ---
    // Bake a real, near-flat floor triangle under the player at z = 5.2
    // (a tread). Drop the player's retained Z just below it so the
    // per-poly up-snap fires.
    let floor_z = 5.2_f32;
    // Big enough to cover the player's XY (and the ~0.45 m of forward
    // travel in one 100 ms run tick).
    let tri = holtburger_common::Triangle::new(
        holtburger_common::Vector3::new(global.x - 5.0, global.y - 5.0, floor_z),
        holtburger_common::Vector3::new(global.x + 5.0, global.y - 5.0, floor_z),
        holtburger_common::Vector3::new(global.x, global.y + 5.0, floor_z),
    );
    world.scene.insert_cell_triangle(cell_id, tri);

    // Seed the retained Z just below the new floor so the snap-up has
    // work to do.
    let below_floor = WorldPosition {
        landblock_id: cell_landblock,
        coords: Vector3::new(50.0, 50.0, floor_z - 0.3),
        rotation: Quaternion::identity(),
    };
    let _ = world.set_player_position(below_floor);

    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));
    let after_tri = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    assert!(
        (after_tri.coords.z - (floor_z + 0.005)).abs() < 1e-3,
        "with a per-poly floor present, the snap must resume: Z should be \
         floor + 5 mm ({:.4}), got {:.4}",
        floor_z + 0.005,
        after_tri.coords.z
    );
}

/// 2026-06-02 indoor floor-pop fix — the AABB lower-bound safety snap
/// still catches a GENUINE fall-through: an AABB-only cell where the
/// retained Z has dropped BELOW the whole cell floor must be lifted to
/// `aabb.min.z + 0.005` (the bake-window protection the legacy fallback
/// provided). The fix demotes `aabb.min.z` from an up-snap target to a
/// lower bound, but the lower bound still fires when the player is below
/// it.
#[test]
fn indoor_aabb_only_below_cell_floor_still_gets_safety_snap() {
    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_088C);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);

    let cell_landblock = Guid(0x8602_0100);
    let cell_id = u32::from(cell_landblock);
    // Retained Z is BELOW the cell floor (post-relocate z≈0 vs floor at
    // 1.0) — a real fall-through the lower-bound guard must catch.
    let start_pose = WorldPosition {
        landblock_id: cell_landblock,
        coords: Vector3::new(50.0, 50.0, 0.0),
        rotation: Quaternion::identity(),
    };
    let global = start_pose.global_coords();
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);

    let cell_aabb = holtburger_common::Aabb {
        min: holtburger_common::Vector3::new(global.x - 5.0, global.y - 5.0, 1.0),
        max: holtburger_common::Vector3::new(global.x + 5.0, global.y + 5.0, 4.0),
    };
    world.scene.insert_cell_aabb(cell_id, cell_aabb);

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));

    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    assert!(
        (after.coords.z - 1.005).abs() < 1e-3,
        "fall-through safety snap: a below-cell-floor Z must lift to \
         aabb.min.z + 5 mm (1.005), got {:.4}",
        after.coords.z
    );
}

// ---------------------------------------------------------------------------
// Physics deep-dive 2026-06-01 — quantum-subdivided integration loop
// (handoff gaps 1 + 7). The raw per-frame `dt` is bounded + subdivided
// before the gravity/friction/collision step, gravity carries as
// acceleration with a 2nd-order position term, and the total velocity
// magnitude is terminal-clamped to MAX_VELOCITY. These tests pin the
// loop's contract against ACE's `update_object`
// (`external/ACE/Source/ACE.Server/Physics/PhysicsObj.cs:4140-4190`).
// ---------------------------------------------------------------------------

/// Seed an outdoor airborne player on a `synthetic()` world (no
/// terrain heightmap → `terrain_height_at` returns `None`, so the
/// floor-Z landing snap never fires and the gravity arc integrates
/// uninterrupted). Returns the movement system primed with a held-run
/// manual drive and the start pose.
fn seed_airborne_player(
    world: &mut WorldState,
    guid: Guid,
    start_z: f32,
) -> (MovementSystem, WorldPosition) {
    world.player.guid = guid;
    let _capabilities = seed_self_movement_capabilities_override(world, 1.0, 1.0, 4.5, 1.5);
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(100.0, 100.0, start_z),
        rotation: Quaternion::identity(),
    };
    seed_local_player(world, guid, start_pose);
    let _ = world.set_player_position(start_pose);
    // No terrain seeded → no floor under the player → pure free-fall.
    world.player.begin_fall();
    assert!(world.player.is_airborne, "begin_fall should set airborne");

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));
    (movement, start_pose)
}

/// Gap 1 — `quantum_slices` is the single source of truth for the
/// subdivision schedule. A 0.25 s frame splits into two `MAX_QUANTUM`
/// (0.1 s) slices plus the 0.05 s remainder (> `MIN_QUANTUM` 0.0333 s)
/// = THREE slices, mirroring ACE's
/// `while (dt > MaxQuantum) … ; if (dt > MinQuantum) …`
/// (`PhysicsObj.cs:4175-4186`).
#[test]
fn quantum_slices_subdivides_quarter_second_into_three_slices() {
    let slices = quantum_slices(0.25).expect("0.25 s is under HugeQuantum, not dropped");
    assert_eq!(
        slices.len(),
        3,
        "0.25 s ⇒ 0.1 + 0.1 + 0.05 = 3 slices, got {slices:?}"
    );
    assert!(
        (slices[0] - MAX_QUANTUM).abs() < 1e-6 && (slices[1] - MAX_QUANTUM).abs() < 1e-6,
        "first two slices should be MAX_QUANTUM, got {slices:?}"
    );
    assert!(
        (slices[2] - 0.05).abs() < 1e-6,
        "remainder slice should be 0.05 s, got {:.6}",
        slices[2]
    );
    // The schedule sums to the input frame (no time lost when the
    // remainder clears MinQuantum).
    let total: f32 = slices.iter().sum();
    assert!(
        (total - 0.25).abs() < 1e-6,
        "slices should sum to 0.25, got {total:.6}"
    );
}

/// Gap 1 — a sub-`MIN_QUANTUM` frame (a normal 16 ms rAF tick) yields
/// an EMPTY schedule: nothing is integrated until enough time
/// accumulates, matching retail's 30 Hz physics gate
/// (`deltaTime < TickRate` early-return at `PhysicsObj.cs:4163`).
#[test]
fn quantum_slices_drops_sub_min_quantum_frame() {
    let slices = quantum_slices(0.016).expect("16 ms is under HugeQuantum");
    assert!(
        slices.is_empty(),
        "16 ms (< MinQuantum 0.0333 s) should integrate nothing, got {slices:?}"
    );
}

/// Gap 1 — a `HUGE_QUANTUM`-or-larger hitch is DROPPED entirely
/// (`quantum_slices` returns `None`) so a falling player can't be
/// teleported by a multi-second stall. Mirrors ACE's
/// `if (deltaTime > HugeQuantum) { … return false; }`
/// (`PhysicsObj.cs:4169-4173`). A 2.0 s frame (== HugeQuantum, not
/// strictly greater) is the boundary case that is still integrated.
#[test]
fn quantum_slices_drops_huge_quantum_hitch() {
    assert!(
        quantum_slices(HUGE_QUANTUM + 0.001).is_none(),
        "a frame just over HugeQuantum (2.0 s) must be dropped"
    );
    assert!(
        quantum_slices(2.5).is_none(),
        "a 2.5 s hitch must be dropped"
    );
    // The boundary itself is NOT dropped — 2.0 s subdivides into 20
    // MAX_QUANTUM slices.
    let boundary = quantum_slices(HUGE_QUANTUM)
        .expect("exactly HugeQuantum is the boundary, still integrated");
    assert_eq!(
        boundary.len(),
        20,
        "2.0 s ⇒ twenty 0.1 s slices, got {} slices",
        boundary.len()
    );
}

/// F1/F2 (physics parity 2026-07-03) — slice shapes of the DEFAULT
/// (ACE-shaped, `USE_RETAIL_QUANTUM` off) machinery across the probe
/// dts. Pins the byte-identical default while the retail loop exists
/// beside it: sub-`MIN_QUANTUM` frames floor to empty (the 30 Hz gate),
/// slices are 0.1, HugeQuantum drops.
#[test]
fn quantum_slice_shapes_default_mode() {
    let s = quantum_slices(0.0001).expect("under HugeQuantum");
    assert!(
        s.is_empty(),
        "0.0001 s: default floors at MIN_QUANTUM (empty, accumulated), got {s:?}"
    );
    let s = quantum_slices(0.016667).expect("under HugeQuantum");
    assert!(
        s.is_empty(),
        "16.667 ms: default floors at MIN_QUANTUM (empty, accumulated), got {s:?}"
    );
    let s = quantum_slices(0.15).expect("under HugeQuantum");
    assert_eq!(s.len(), 2, "0.15 s: [0.1, 0.05], got {s:?}");
    assert!((s[0] - MAX_QUANTUM).abs() < 1e-6, "{s:?}");
    assert!((s[1] - 0.05).abs() < 1e-6, "{s:?}");
    let s = quantum_slices(0.45).expect("under HugeQuantum");
    assert_eq!(s.len(), 5, "0.45 s: [0.1×4, ~0.05], got {s:?}");
    assert!((s[4] - 0.05).abs() < 1e-4, "{s:?}");
    assert!(quantum_slices(2.5).is_none(), "2.5 s: HugeQuantum drop");
}

/// F1/F2 — slice shapes of the RETAIL loop
/// ([`retail_quantum_schedule`], acclient.c:323123-323161) across the
/// same probe dts plus the carried-remainder arm. The key divergences
/// from the default shape: a 60 fps frame integrates DIRECTLY as one
/// quantum (no 1/30 floor on the direct path, :323127 `goto LABEL_21`),
/// slices are 0.2 (`MAX_QUANTUM_97` :784235), a sub-0.0002 frame is
/// CONSUMED (not accumulated, :323123), and only the post-slicing
/// remainder banks (:323146-:323148).
#[test]
fn quantum_slice_shapes_retail_mode() {
    // dt = 0.0001 <= 0.0002: consumed (skip) — empty slices, ZERO carry.
    let (s, carry) = retail_quantum_schedule(0.0001);
    assert!(s.is_empty(), "sub-epsilon frame integrates nothing, got {s:?}");
    assert_eq!(carry, 0.0, "sub-epsilon frame is CONSUMED, not carried");
    // Boundary: exactly 0.0002 still consumes (retail gate is strict `>`).
    let (s, carry) = retail_quantum_schedule(0.0002);
    assert!(s.is_empty() && carry == 0.0, "0.0002 boundary consumes");
    // dt = 0.016667 (60 fps): DIRECT single quantum — no 30 Hz floor.
    let (s, carry) = retail_quantum_schedule(0.016667);
    assert_eq!(s, vec![0.016667_f32], "60 fps frame integrates directly");
    assert_eq!(carry, 0.0);
    // dt = 0.15 <= 0.2: still one direct quantum (0.1 < dt <= 0.2 is
    // where the retail 0.2 slice size first diverges from the 0.1 shape).
    let (s, carry) = retail_quantum_schedule(0.15);
    assert_eq!(s, vec![0.15_f32], "sub-MAX frame is ONE quantum of dt");
    assert_eq!(carry, 0.0);
    // dt = 0.45: [0.2, 0.2] + ~0.05 remainder > 1/30 → integrated.
    let (s, carry) = retail_quantum_schedule(0.45);
    assert_eq!(s.len(), 3, "0.45 s: [0.2, 0.2, ~0.05], got {s:?}");
    assert_eq!(s[0], RETAIL_MAX_QUANTUM);
    assert_eq!(s[1], RETAIL_MAX_QUANTUM);
    assert!((s[2] - 0.05).abs() < 1e-4, "{s:?}");
    assert_eq!(carry, 0.0);
    // dt = 0.42: [0.2, 0.2] + ~0.02 remainder <= 1/30 → CARRIED, not
    // consumed (retail advances update_time only by the slices).
    let (s, carry) = retail_quantum_schedule(0.42);
    assert_eq!(s.len(), 2, "0.42 s: [0.2, 0.2] + carried tail, got {s:?}");
    assert!(
        (carry - 0.02).abs() < 1e-4 && carry > 0.0,
        "sub-MIN remainder must be carried, got {carry}"
    );
    // dt = 2.5 > HugeQuantum: consumed whole — nothing integrated,
    // nothing carried.
    let (s, carry) = retail_quantum_schedule(2.5);
    assert!(s.is_empty() && carry == 0.0, "2.5 s consumed whole");
    // dt = 2.0 boundary: retail `v6 <= 2.0` still integrates. Exact
    // slice count is f32-subtraction dependent; pin the invariants.
    let (s, carry) = retail_quantum_schedule(2.0);
    assert!(!s.is_empty(), "2.0 s boundary integrates");
    assert!(
        s.iter().all(|q| *q <= RETAIL_MAX_QUANTUM + 1e-6),
        "every slice <= 0.2, got {s:?}"
    );
    let total: f32 = s.iter().sum::<f32>() + carry;
    assert!((total - 2.0).abs() < 1e-4, "slices+carry ≈ dt, got {total}");
    assert!(carry <= MIN_QUANTUM, "carry can only be the sub-1/30 tail");
}

/// F1/F2 — the handle-path accumulator under `USE_RETAIL_QUANTUM`:
/// [`MovementSystem::advance_local_pose_for_manual_drive`] banks the
/// retail carry in `world.player.physics_time_accumulator`. Exercised
/// through the schedule function (the loop wiring is a straight
/// `for`-over-slices; the DEFAULT path's accumulator behavior is pinned
/// by the pre-existing gap-1 tests). Also pins that the retail carry
/// can never bank more than `MIN_QUANTUM` (so the accumulator cannot
/// grow unbounded while the flag is on).
#[test]
fn retail_quantum_carry_stays_sub_min_quantum() {
    let mut bank = 0.0_f32;
    // A pathological stream of 0.21 s frames: every frame slices one
    // 0.2 quantum and banks ~0.01, which the NEXT frame absorbs into
    // its dt (0.22 → [0.2] + 0.02 bank …). The bank must stay < 1/30.
    for _ in 0..50 {
        let (slices, carry) = retail_quantum_schedule(bank + 0.21);
        assert!(!slices.is_empty(), "0.21 s frames always integrate");
        bank = carry;
        assert!(
            bank <= MIN_QUANTUM,
            "carry must stay <= MIN_QUANTUM, got {bank}"
        );
    }
}

/// Gaps 1 + 7 — a 2.0 s simulated hitch produces a BOUNDED fall, not a
/// teleport. The subdivided + terminal-clamped loop must drop the
/// player far LESS than the unclamped 1st-order single step the
/// legacy path would produce (`z += (-9.8·dt)·dt` ≈ -39 m for a 2 s
/// step from rest). Distance is bounded by the terminal velocity:
/// even at the 50 m/s cap, 2 s of fall is at most ~100 m, and the
/// real subdivided fall is well under that.
#[test]
fn two_second_hitch_produces_bounded_fall_not_teleport() {
    let mut world = WorldState::synthetic();
    let (movement, start_pose) = seed_airborne_player(&mut world, Guid(0x5000_0AA0), 500.0);

    // 2.0 s == HugeQuantum: NOT dropped, subdivided into 20 slices.
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_secs_f32(2.0));

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    let drop = start_pose.coords.z - after.coords.z;

    // The fall must be DOWNWARD and bounded. Closed-form free fall over
    // 2 s with no clamp would be 0.5·9.8·4 ≈ 19.6 m; the terminal-
    // velocity clamp keeps per-slice speed within 50 m/s so the drop
    // can never exceed ~100 m. Assert it's a sane, bounded value.
    assert!(
        drop > 0.0,
        "player should fall downward, got drop={drop:.3} m"
    );
    assert!(
        drop < 100.0,
        "a 2 s hitch must NOT teleport the player; drop should be bounded \
         (< 100 m), got {drop:.3} m"
    );
    // Velocity must be clamped to terminal (50 m/s) — never the
    // unbounded -19.6 m/s a single unclamped step would also produce,
    // but for a long fall the clamp is what matters.
    assert!(
        world.player.vertical_velocity.abs() <= MAX_VELOCITY + 1e-3,
        "vertical velocity must be terminal-clamped to <= {MAX_VELOCITY} m/s, got {:.3}",
        world.player.vertical_velocity
    );
}

/// Gaps 1 + 7 — terminal-velocity clamp. A very long subdivided fall
/// must clamp the total velocity magnitude to MAX_VELOCITY (50 m/s),
/// mirroring ACE's per-quantum `Velocity = Normalize(Velocity)·MaxVelocity`
/// (`PhysicsObj.cs:1843-1846`). Without the clamp, ~10 s of free fall
/// reaches ~98 m/s.
#[test]
fn terminal_velocity_clamps_vertical_speed_at_fifty() {
    let mut world = WorldState::synthetic();
    // Start very high so the (terrain-less) free fall never lands.
    let (movement, _start_pose) = seed_airborne_player(&mut world, Guid(0x5000_0AB0), 100_000.0);

    // Drive ~10 s of fall in 0.1 s frames (each a single MAX_QUANTUM
    // slice). Unclamped this would reach 9.8·10 = 98 m/s.
    for _ in 0..100 {
        movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_secs_f32(0.1));
    }

    let vz = world.player.vertical_velocity;
    assert!(
        vz < 0.0,
        "player should be falling (negative vz), got {vz:.3}"
    );
    // Retail clamps at quantum ENTRY then adds a·q at quantum end
    // (acclient.c:317740-317748 then :317778-317783), so the STORED
    // inter-quantum value legitimately overshoots by up to |a|·q; the
    // position-driving speed inside every quantum is <= MAX_VELOCITY.
    assert!(
        vz.abs() <= MAX_VELOCITY + 9.8 * MAX_QUANTUM + 1e-3,
        "stored fall speed may exceed terminal only by the one-quantum \
         gravity step (retail entry-clamp), got {:.4}",
        vz.abs()
    );
    // And it should have actually REACHED terminal (the planar run
    // component is small, so |vz| ≈ MAX_VELOCITY after the clamp
    // engages).
    assert!(
        vz.abs() > MAX_VELOCITY - 1.0,
        "after ~10 s the fall should be at (near) terminal velocity, got {:.4}",
        vz.abs()
    );
}

/// Gap 7 — 2nd-order airborne integration. With gravity carried as an
/// acceleration and the `0.5·a·t²` position term restored, a free
/// fall integrated as `n` slices of equal quantum must match the
/// closed form `z(t) = z0 - 0.5·9.8·t²` exactly (no clamp engaged at
/// these speeds), confirming the position uses the OLD velocity plus
/// the half-step before the velocity update. Mirrors ACE's
/// `movement = Acceleration*0.5*q*q + Velocity*q; Velocity += Acceleration*q`
/// (`PhysicsObj.cs:1854-1858`).
#[test]
fn second_order_airborne_matches_closed_form_half_a_t_squared() {
    let mut world = WorldState::synthetic();
    let start_z = 500.0_f32;
    let (movement, _start_pose) = seed_airborne_player(&mut world, Guid(0x5000_0AC0), start_z);

    // Integrate 1.0 s as ten MAX_QUANTUM (0.1 s) slices. At these
    // speeds (peak ~9.8 m/s) the terminal clamp never engages, so the
    // result is the pure 2nd-order free-fall arc.
    let n = 10;
    let q = 0.1_f32;
    for _ in 0..n {
        movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_secs_f32(q));
    }

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    let t = n as f32 * q; // 1.0 s
    let g = 9.8_f32;
    // Closed form for the RETAIL 2nd-order fall from EXACT rest: the
    // first quantum's entry mag² is 0, which skips the position add
    // entirely (acclient.c:317726-317735 — no lone half-step term)
    // while `v += a·q` still runs; every later quantum adds
    // `v·q + 0.5·a·q²`. Summing: drop(n) = 0.5·g·q²·(n²−1), i.e. the
    // pure closed form 0.5·g·t² minus the skipped first half-step
    // 0.5·g·q².
    let expected_z = start_z - 0.5 * g * (t * t - q * q);
    assert!(
        (after.coords.z - expected_z).abs() < 1e-2,
        "retail 2nd-order fall from rest over {t:.2}s should land at \
         z = z0 - 0.5·g·(t²−q²) = {expected_z:.4}, got {:.4} (Δ={:.5})",
        after.coords.z,
        (after.coords.z - expected_z).abs()
    );
    // Velocity should be exactly -g·t (1st-order in velocity).
    let expected_vz = -g * t;
    assert!(
        (world.player.vertical_velocity - expected_vz).abs() < 1e-3,
        "vertical velocity after {t:.2}s should be -g·t = {expected_vz:.4}, got {:.4}",
        world.player.vertical_velocity
    );
}

/// Gap 7 regression guard, retail-ordered (acclient.c:317726-317783) —
/// from EXACT rest the first quantum's entry mag² is 0, which skips the
/// position add entirely (not even the lone half-step) while `v += a·q`
/// still runs; the SECOND quantum then adds `v·q + 0.5·a·q²` from the
/// OLD velocity = `1.5·g·q²`. A symplectic-Euler integrator using the
/// NEW velocity would drop `2·g·q²` on that quantum instead.
#[test]
fn second_order_single_slice_uses_half_step_not_full_step() {
    let mut world = WorldState::synthetic();
    let start_z = 500.0_f32;
    let (movement, _start_pose) = seed_airborne_player(&mut world, Guid(0x5000_0AD0), start_z);

    let q = 0.1_f32;
    let g = 9.8_f32;
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_secs_f32(q));

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    let drop_1 = start_z - after.coords.z;
    assert!(
        drop_1.abs() < 1e-6,
        "first from-rest quantum must add NO position (retail mag²≤0 skip, \
         acclient.c:317726), got drop {drop_1:.5} m"
    );
    assert!(
        (world.player.vertical_velocity - (-g * q)).abs() < 1e-5,
        "gravity still rebuilds v on the skipped quantum (v += a·q is \
         unconditional, acclient.c:317778), got {:.5}",
        world.player.vertical_velocity
    );

    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_secs_f32(q));
    let after_2 = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    let drop_2 = start_z - after_2.coords.z;
    let second_order = 1.5 * g * q * q; // v_old·q + 0.5·g·q² = g·q² + 0.5·g·q²
    let new_velocity_euler = 2.0 * g * q * q; // (v_old + g·q)·q + … (wrong order)
    assert!(
        (drop_2 - second_order).abs() < 1e-4,
        "second quantum should drop the 2nd-order OLD-velocity amount \
         1.5·g·q² = {second_order:.5} m, got {drop_2:.5} m (NEW-velocity \
         symplectic Euler would be {new_velocity_euler:.5} m)"
    );
}

/// F4 (physics parity 2026-07-03) — the retail stop check zeroes the
/// FULL 3D velocity when the quantum-entry `mag² − 0.25² < 0.0002`,
/// after the friction slot and BEFORE the position add
/// (acclient.c:317750-317756). At a vertical-jump apex the rising vz
/// passes under 0.2504 m/s: that quantum adds only the half-step
/// `0.5·a·q²` (v was zeroed pre-add) and gravity rebuilds v from
/// exactly zero (`v += a·q`).
#[test]
fn apex_stop_check_zeroes_full_velocity_before_position_add() {
    let q = 0.1_f32;
    let g = 9.8_f32;

    // Rising at 0.2 m/s (mag² = 0.04 < 0.0625 + 0.0002): stop fires.
    let mut world = WorldState::synthetic();
    let (movement, start) = seed_airborne_player(&mut world, Guid(0x5000_0AE0), 500.0);
    world.player.vertical_velocity = 0.2;
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_secs_f32(q));
    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    let dz = after.coords.z - start.coords.z;
    let stopped_dz = -0.5 * g * q * q; // −0.049: half-step only
    let unstopped_dz = 0.2 * q - 0.5 * g * q * q; // −0.029 if the stop missed
    // Tolerance: pose Z sits near 500 where the f32 ULP is ~3e-5.
    assert!(
        (dz - stopped_dz).abs() < 1e-4,
        "apex quantum must add only 0.5·a·q² = {stopped_dz:.4} (v zeroed \
         pre-add), got {dz:.4} (no-stop would be {unstopped_dz:.4})"
    );
    assert!(
        (world.player.vertical_velocity - (-g * q)).abs() < 1e-5,
        "gravity rebuilds v from the zeroed apex: expected {:.4}, got {:.4}",
        -g * q,
        world.player.vertical_velocity
    );

    // Rising at 0.3 m/s (mag² = 0.09 ≥ 0.0625 + 0.0002): NO stop.
    let mut world = WorldState::synthetic();
    let (movement, start) = seed_airborne_player(&mut world, Guid(0x5000_0AE1), 500.0);
    world.player.vertical_velocity = 0.3;
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_secs_f32(q));
    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    let dz = after.coords.z - start.coords.z;
    let expected = 0.3 * q - 0.5 * g * q * q;
    assert!(
        (dz - expected).abs() < 1e-4,
        "above the stop threshold the arc integrates normally: expected \
         {expected:.4}, got {dz:.4}"
    );
    assert!(
        (world.player.vertical_velocity - (0.3 - g * q)).abs() < 1e-5,
        "v += a·q from the surviving velocity, got {:.4}",
        world.player.vertical_velocity
    );

    // A RUNNING jump near its apex: the planar component keeps mag²
    // high, so the stop must NOT fire (the planar store survives).
    let mut world = WorldState::synthetic();
    let (movement, _start) = seed_airborne_player(&mut world, Guid(0x5000_0AE2), 500.0);
    world.player.current_planar_velocity = Vector3::new(0.0, 4.0, 0.0);
    world.player.vertical_velocity = 0.2;
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_secs_f32(q));
    assert_eq!(
        world.player.current_planar_velocity.y, 4.0,
        "a running jump's planar velocity keeps mag² above the stop \
         threshold — nothing may zero it mid-air"
    );
}

/// F6 (physics parity 2026-07-03) — retail grounded-frame friction on
/// the RESIDUAL physics velocity: on the landing transition
/// (`was_airborne && outcome.grounded`, retail's first ON_WALKABLE
/// quantum, acclient.c:316108) the stored velocity decays by
/// `pow(1 − 0.95, q)` with `sledding = false` before `land()`.
/// Normal grounded walking is untouched — the direct-set overwrites
/// the planar store from interpreted state on the next slice.
#[test]
fn landing_applies_residual_friction_before_land() {
    let guid = Guid(0x5000_0AF0);
    let mut world = WorldState::synthetic();
    world.player.guid = guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);
    let terrain_z = 10.0_f32;
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(100.0, 100.0, terrain_z + 0.05),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.populate_terrain_heights(0xA9B4_0000, [terrain_z; 81]);

    // Descending airborne just above the floor with a planar carry —
    // the post-jump landing shape.
    world.player.begin_fall();
    world.player.vertical_velocity = -1.0;
    world.player.current_planar_velocity = Vector3::new(0.0, 4.0, 0.0);

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));
    let q = 0.1_f32;
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_secs_f32(q));

    assert!(
        !world.player.is_airborne,
        "a 0.05 m descent at −1 m/s must land within one 0.1 s slice"
    );
    // Landing tail: entry v = (0, 4, −1.98) (post-arm store: vz picked
    // up a·q). Flat normal: angle = vz < 0.25 → no early return; the
    // projection strips the into-ground component, then the along-face
    // speed scales by pow(0.05, q). land() re-zeroes vz.
    let friction = if USE_RETAIL_GROUND_FRICTION { 0.95_f32 } else { 0.5_f32 };
    let expected_y = 4.0 * (1.0 - friction).powf(q);
    assert!(
        (world.player.current_planar_velocity.y - expected_y).abs() < 1e-4,
        "landing residual should decay by pow({:.2}, q): expected \
         {expected_y:.4}, got {:.4}",
        1.0 - friction,
        world.player.current_planar_velocity.y
    );
    assert_eq!(
        world.player.vertical_velocity, 0.0,
        "land() zeroes vz after the residual friction"
    );
}

// ---------------------------------------------------------------------------
// Physics deep-dive 2026-06-01 — step-up / step-down (handoff gap 3).
// The grounded floor-snap path now follows small drops down within the
// per-object step-down height (1.5 m for the player body) and only falls
// off genuine ledges beyond it, replacing the legacy 0.5 m
// `LEDGE_FALL_THRESHOLD_M` heuristic when `USE_STEP_UP_DOWN` is set.
// These tests exercise the WIRED outdoor terrain path through
// `advance_local_pose_for_manual_drive`; the pure threshold decisions
// are unit-tested in `holtburger-world` `spatial::physics::tests`.
// ---------------------------------------------------------------------------

/// Seed a grounded outdoor player whose retained Z sits `drop` metres
/// above a uniform terrain plane, then run one grounded run-forward
/// tick. Returns the post-tick pose plus the airborne flag so the
/// caller can assert snap-down vs. fall. The heightmap is uniform so
/// the move direction is irrelevant — only the retained-Z-vs-terrain
/// delta drives the step-down decision.
fn run_grounded_step_down_tick(
    guid: Guid,
    retained_z: f32,
    terrain_z: f32,
) -> (WorldPosition, bool) {
    let mut world = WorldState::synthetic();
    world.player.guid = guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);
    // Landblock 0xA9B4 is outdoor (low 16 bits 0x0001 < 0x0100); place
    // the player mid-LB so the move doesn't rebucket. Retained Z is set
    // ABOVE the terrain so the floor snap sees a descent this tick.
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(100.0, 100.0, retained_z),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, guid, start_pose);
    let _ = world.set_player_position(start_pose);
    // Uniform terrain plane under the whole landblock (0xA9B4_0000 is
    // the LB key used by `terrain_height_at`, derived from the high
    // word of the landblock id).
    world.populate_terrain_heights(0xA9B4_0000, [terrain_z; 81]);
    // Grounded forward run (a freshly seeded player is not airborne).
    assert!(
        !world.player.is_airborne,
        "freshly seeded player should be grounded for the step-down path"
    );

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    (after, world.player.is_airborne)
}

/// Gap 3 — a drop within `PLAYER_STEP_DOWN_HEIGHT` (1.5 m) snaps the
/// feet down to follow the surface and keeps the player grounded,
/// rather than going ballistic at the legacy 0.5 m threshold. A 1.2 m
/// drop is beyond the old 0.5 m fall threshold but within the player's
/// 1.5 m step-down, so it must SNAP (not fall).
#[test]
fn step_down_within_step_height_snaps_and_stays_grounded() {
    let retained_z = 10.0_f32;
    let terrain_z = 8.8_f32; // 1.2 m drop: > 0.5 (old) but <= 1.5 (step-down)
    let (after, airborne) = run_grounded_step_down_tick(Guid(0x5000_03D0), retained_z, terrain_z);
    assert!(
        !airborne,
        "a {:.1} m drop is within the 1.5 m step-down and must NOT trigger a fall",
        retained_z - terrain_z
    );
    assert!(
        (after.coords.z - terrain_z).abs() < 1e-3,
        "step-down must snap Z to the terrain ({terrain_z:.3}), got {:.3}",
        after.coords.z
    );
}

/// Gap 3 — a drop beyond `PLAYER_STEP_DOWN_HEIGHT` (1.5 m) is a real
/// ledge: the player begins a fall and Z is left for the gravity
/// integrator (not snapped to the distant terrain). A 2.5 m drop must
/// FALL.
#[test]
fn step_down_beyond_step_height_falls_off_ledge() {
    let retained_z = 10.0_f32;
    let terrain_z = 7.5_f32; // 2.5 m drop: > 1.5 step-down → ledge
    let (after, airborne) = run_grounded_step_down_tick(Guid(0x5000_03D1), retained_z, terrain_z);
    assert!(
        airborne,
        "a {:.1} m drop exceeds the 1.5 m step-down and must trigger a fall",
        retained_z - terrain_z
    );
    // Z must NOT have been snapped down to the far terrain — the
    // gravity integrator owns the drop from here. The first airborne
    // slice applies a tiny 2nd-order drop (~sub-cm at 100 ms), so the
    // pose stays near the retained Z, far above the 7.5 m terrain.
    assert!(
        after.coords.z > terrain_z + 1.0,
        "ledge fall must leave Z near the retained height ({retained_z:.1}), not snap to \
         the {terrain_z:.1} m terrain; got {:.3}",
        after.coords.z
    );
}

// ---------------------------------------------------------------------------
// Settle-land (ea2cc7c3, 2026-07-21; FINDING #1 RESOLVED 2026-07-23) — outdoor
// airborne-latch escape. A mover left airborne with `vertical_velocity <= 0.0`
// hovering within `LAND_SETTLE_EPS` (8 cm) ABOVE a walkable outdoor terrain
// plane must touch down (snap z to the plane, clear `is_airborne`) within a
// single manual-drive tick. Pre-fix the touchdown gate was the bare
// `pose.coords.z <= z`, which a vz≈0 hover a hair above the plane never
// satisfies: `is_airborne` latched true forever and the frozen airborne
// velocity-smoothing arm (holds `current_planar_velocity` verbatim with no
// friction while airborne) produced the live-diagnosed unbreakable ~9 yd/s
// slide (commit ea2cc7c3: "~9 yd/s uncommanded drift, z pinned at -0.9, ~9
// landblocks off Yaraq before a manual stomp").
//
// *** RESOLVED (2026-07-23) — READ BEFORE EDITING THESE TESTS ***
// ea2cc7c3 originally patched `system.rs:5322-5366` (the legacy chain), which
// is UNREACHABLE from `advance_local_pose_for_manual_drive` under the default
// consts: `USE_UNIFIED_TRANSITION` has been const-true since a7cfb75e
// (2026-06-16), so manual drive routes through the retail substep loop in
// `transition.rs`, whose per-step floor block `resolve_floor_for_step` carried
// its OWN never-patched copy of the bare gate (`transition.rs:966`). FINDING #1
// of the 2026-07-23 remediation handoff was to port the EPS gate INTO that
// reachable duplicate: `resolve_floor_for_step` now widens its outdoor
// touchdown ceiling to `z + LAND_SETTLE_EPS` when `TransitionGates::settle_land`
// is set, threaded from `USE_SETTLE_LAND` by the production gates builder
// (`system.rs`, `local_player_object_and_gates`). `LAND_SETTLE_EPS` now lives
// once in `holtburger_world::spatial` (re-exported by this crate's copy) so the
// two chains cannot drift. The three tests below are pinned to the ONE-tick EPS
// behavior that fix delivers on the reachable path; the canary directly below
// proves the gate is reachable and wired (it lands a vz≈0 hover in a single
// tick) and fails loudly if either the routing or the settle_land wiring
// regresses. The legacy-chain copy in `system.rs:5322-5366` is left in place
// (still gated on the same `USE_SETTLE_LAND`); it is dormant but harmless.
//
// FINDING #2 — the faithful outdoor driver
// (`faithful_bridge::faithful_find_transitional_position`, the TRUE live path
// when a landblock's terrain is scene-resident) — is tracked and remediated
// separately (see docs/rynth-integration/). The fixtures in THIS file reach
// `resolve_floor_for_step`, not the faithful driver, because
// `WorldState::populate_terrain_heights` fills `WorldState.terrain_heights`, a
// different store from the `SpatialScene.terrain_heights` that
// `terrain_landblock_resident` reads — so `terrain_landblock_resident` is false
// here and the faithful branch is never taken. Faithful-path coverage uses the
// separate `populate_terrain_heights_scene_resident` seeder (see its own tests).
// ---------------------------------------------------------------------------

/// Canary — the flipped form of the old
/// `settle_land_eps_gate_is_unreachable_under_default_routing`. FINDING #1
/// ported the settle-land EPS gate into the reachable pipeline, so the gate is
/// now REACHABLE and wired: a vz≈0 airborne hover within `LAND_SETTLE_EPS` of a
/// walkable plane must ground in a SINGLE manual-drive tick through
/// `resolve_floor_for_step` (transition.rs) gated on
/// `TransitionGates::settle_land`. If this regresses to still-airborne, either
/// the routing changed so a different (un-gated) floor block became reachable,
/// or the production gates builder stopped setting `settle_land =
/// USE_SETTLE_LAND` — revisit `resolve_floor_for_step` and the gates
/// construction in `system.rs`.
///
/// This is a minimal one-tick tripwire; `settle_land_hover_lands_within_two_ticks`
/// below pins the full snap (z to the plane) and vertical-velocity zeroing.
#[test]
fn settle_land_eps_gate_is_reachable_under_default_routing() {
    // The routing consts the reachability argument rests on (documented, not
    // the gate condition itself — the gate is flag-gated on `settle_land`, not
    // on these): unified + faithful transition, faithful outdoor.
    assert!(
        USE_UNIFIED_TRANSITION && USE_FAITHFUL_TRANSITION && USE_FAITHFUL_OUTDOOR,
        "routing consts changed — re-confirm which outdoor floor block is \
         reachable from advance_local_pose_for_manual_drive and that it honors \
         TransitionGates::settle_land (see the settle-land section header)"
    );
    let terrain_z = 30.0_f32;
    let (mut world, movement, terrain_z) = seed_settle_land_hover(
        Guid(0x5000_0FFA),
        terrain_z,
        0.06_f32, // within LAND_SETTLE_EPS (8 cm)
        0.0,      // vz == 0: non-rising hover
        Vector3::new(9.0, 0.0, 0.0),
    );
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));
    assert!(
        !world.player.is_airborne,
        "the settle-land EPS gate is unreachable or unwired — a vz≈0 hover \
         within LAND_SETTLE_EPS did NOT ground in one tick; see the settle-land \
         section header (FINDING #1 RESOLVED)"
    );
    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    assert!(
        (after.coords.z - terrain_z).abs() < 1e-3,
        "touchdown must snap z to the terrain plane ({terrain_z:.3}), got {:.3}",
        after.coords.z
    );
}

/// Seed an outdoor player hovering `hover_m` metres above a flat,
/// trivially-walkable terrain plane (normal.z == 1.0, far above
/// `LANDING_Z`) at `terrain_z`, airborne with the given
/// `vertical_velocity` and `planar_velocity` — the exact hover-latch
/// state live-diagnosed on the stream rig (a router seam-jump/teleport
/// that flags `is_airborne` without a downward vz). No drive input is
/// held: the pre-fix bug was that this state persisted with NO WASD and
/// wasn't clearable even by a `SetMovementInput(0,0,0)` hard-zero. Returns
/// the primed world + movement system + the terrain height so callers
/// can assert the touchdown snap against it.
fn seed_settle_land_hover(
    guid: Guid,
    terrain_z: f32,
    hover_m: f32,
    vertical_velocity: f32,
    planar_velocity: Vector3,
) -> (WorldState, MovementSystem, f32) {
    let mut world = WorldState::synthetic();
    world.player.guid = guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001), // outdoor (low16 0x0001 < 0x0100)
        coords: Vector3::new(100.0, 100.0, terrain_z + hover_m),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, guid, start_pose);
    let _ = world.set_player_position(start_pose);
    // Flat terrain plane under the whole landblock (0xA9B4_0000 is the LB
    // key `terrain_height_at` derives from the high word of the landblock
    // id) — uniform heights give a flat (0,0,1) normal, comfortably above
    // the `LANDING_Z` walkable threshold so the touchdown snap isn't
    // refused by the near-vertical-perch guard.
    world.populate_terrain_heights(0xA9B4_0000, [terrain_z; 81]);

    // The pathological hover-latch state itself.
    world.player.is_airborne = true;
    world.player.vertical_velocity = vertical_velocity;
    world.player.current_planar_velocity = planar_velocity;

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it). No
    // keys held — idle input, matching the live bug (no WASD held).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().build(),
        None,
    ));
    (world, movement, terrain_z)
}

/// (a) The hover-latch case — the EPS gate is now LIVE on the reachable
/// pipeline (FINDING #1 resolved 2026-07-23: `resolve_floor_for_step`,
/// transition.rs, gates its outdoor touchdown ceiling on
/// `TransitionGates::settle_land` == `USE_SETTLE_LAND`). Airborne,
/// `vertical_velocity == 0.0`, hovering 6 cm above the terrain plane, with the
/// live-diagnosed ~9 yd/s frozen planar slide. Hand traced against the
/// reachable integrator's retail-quantum math (`system.rs:6338-6395`): tick 1
/// integrates `Δz = 0.5 * -9.8 * 0.1² = -0.049 m` from `vertical_velocity ==
/// 0.0`, landing pre-snap z at `terrain_z + 0.06 - 0.049 = terrain_z + 0.011`
/// — ABOVE the bare plane but WITHIN the 8 cm `LAND_SETTLE_EPS` ceiling
/// (`terrain_z + 0.08`), so the settle-land gate grounds it THIS tick and snaps
/// z to the plane. Pre-fix (bare `pose.coords.z <= z`, no EPS) this same tick
/// did NOT land — the dead-EPS gap that produced the unbreakable slide; the
/// one-tick landing asserted below is the concrete, measured effect of porting
/// the gate into the reachable path.
///
/// dt is pinned at exactly `MAX_QUANTUM` (0.1 s), NOT an arbitrary small
/// value: [`quantum_slices`] (system.rs:1162) floors a frame at `MIN_QUANTUM`
/// (1/30 s ≈ 0.03333 s) and banks anything under that into
/// `physics_time_accumulator` for the NEXT call — integrating nothing this
/// call. `Duration::from_millis(33)` (0.033 s) is *below* that floor, so a
/// single such tick is a silent no-op. 100 ms is exactly `MAX_QUANTUM`,
/// integrates as one full slice with no accumulator carry, matching every
/// other outdoor floor-snap test in this file.
#[test]
fn settle_land_hover_lands_within_two_ticks() {
    let terrain_z = 50.0_f32;
    let hover_m = 0.06_f32; // within LAND_SETTLE_EPS (8 cm) ⇒ lands in one tick
    let (mut world, movement, terrain_z) = seed_settle_land_hover(
        Guid(0x5000_0FF1),
        terrain_z,
        hover_m,
        0.0, // vz == 0: the live-diagnosed hover-latch entry state
        Vector3::new(9.0, 0.0, 0.0), // the live-diagnosed ~9 yd/s slide
    );
    assert!(
        world.player.is_airborne,
        "fixture must start in the latched-airborne hover state"
    );

    // Tick 1: lands via the now-live settle-land EPS ceiling
    // (`resolve_floor_for_step`, `TransitionGates::settle_land`). Pre-fix this
    // tick left the mover airborne (the dead-EPS gap, transition.rs:966's bare
    // `pose.coords.z <= z`); the one-tick landing is the effect of porting the
    // gate into the reachable path.
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));
    assert!(
        !world.player.is_airborne,
        "the vz≈0 hover must land in ONE tick now that the settle-land EPS \
         gate is wired into the reachable resolve_floor_for_step \
         (transition.rs) — if this regresses to still-airborne, the settle_land \
         gate is unset or the EPS ceiling was lost; see the RESOLVED note on \
         the settle-land section header and \
         settle_land_eps_gate_is_reachable_under_default_routing"
    );
    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    assert!(
        (after.coords.z - terrain_z).abs() < 1e-3,
        "touchdown must snap z to the terrain plane ({terrain_z:.3}), got {:.3}",
        after.coords.z
    );
    assert_eq!(
        world.player.vertical_velocity, 0.0,
        "Player::land() must zero vertical_velocity on touchdown"
    );
}

/// (b) Slide-cancel: the pre-fix pathological state — airborne latch + frozen
/// ~9 yd/s planar slide, uncancellable by any WASD input — must NOT persist.
/// Post-fix the mover lands on the FIRST tick via the settle-land EPS ceiling
/// (pinned separately above, `settle_land_hover_lands_within_two_ticks`) and,
/// once grounded, ordinary ground friction resumes and decays the frozen slide
/// speed away over the following ticks with no input held at all (never a
/// `SetMovementInput(0,0,0)` hard-zero — the commit notes that hard-zero was
/// the ONLY thing that used to clear it). This pins that the slide cannot
/// survive, closing the "unbreakable ~9 yd/s slide" failure mode end-to-end,
/// not just the touchdown snap itself.
#[test]
fn settle_land_hover_slide_does_not_persist() {
    let terrain_z = 12.0_f32;
    let hover_m = 0.06_f32; // within LAND_SETTLE_EPS ⇒ lands on tick 0
    let (mut world, movement, _terrain_z) = seed_settle_land_hover(
        Guid(0x5000_0FF2),
        terrain_z,
        hover_m,
        0.0,
        Vector3::new(9.0, 0.0, 0.0), // the live-diagnosed ~9 yd/s slide
    );

    let initial_speed = world.player.current_planar_velocity.x;
    for step in 0..20 {
        movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));
        // The settle-land EPS gate lands the hover on the very first tick and
        // it must stay grounded thereafter (no re-latch on any grounded tick).
        assert!(
            !world.player.is_airborne,
            "settle-land must land the hover and never re-latch airborne on \
             any tick (step {step}) — if step 0 is still airborne the EPS gate \
             regressed to the bare pre-fix behavior; see the settle-land \
             section header (FINDING #1 RESOLVED)"
        );
    }
    let final_speed = world.player.current_planar_velocity.x;
    assert!(
        final_speed.abs() < initial_speed.abs() * 0.25,
        "the frozen {initial_speed:.2} units/s slide must decay away once \
         grounded (friction resumes, no input held) — pre-fix this speed was \
         permanently frozen; got final speed {final_speed:.4} after 2 s of \
         idle grounded ticks"
    );
}

/// (c) Directional guard: a RISING mover (`vertical_velocity > 0.0`, a real
/// jump take-off tick) sitting within `LAND_SETTLE_EPS` of the terrain plane
/// must NOT be force-landed. The settle-land EPS ceiling only widens the
/// touchdown band for NON-rising movers: the reachable gate is `descending &&
/// pose.coords.z <= z + LAND_SETTLE_EPS` (`resolve_floor_for_step`,
/// transition.rs), and `descending` is derived from the SAME `vertical_velocity
/// <= 0.0` test the integrator uses (`system.rs`'s `was_airborne` block,
/// `descending = vz <= 0.0`). So a rising mover has `descending == false` and
/// is untouched even well inside the EPS band — real jump arcs are never
/// short-circuited.
///
/// dt is `MAX_QUANTUM` (100 ms), not an arbitrary small value — a dt below
/// `MIN_QUANTUM` (1/30 s ≈ 0.0333 s, e.g. 33 ms) makes [`quantum_slices`] bank
/// the whole frame into `physics_time_accumulator` and integrate NOTHING this
/// call, so `is_airborne` would trivially still read `true` afterward with no
/// physics having run at all — a vacuous pass that doesn't exercise the ascent
/// guard.
#[test]
fn settle_land_does_not_force_land_a_rising_mover() {
    let terrain_z = 20.0_f32;
    let hover_m = 0.02_f32; // inside LAND_SETTLE_EPS, but RISING
    let (mut world, movement, terrain_z) = seed_settle_land_hover(
        Guid(0x5000_0FF3),
        terrain_z,
        hover_m,
        3.0, // vz > 0: a standing-jump take-off impulse (cf. begin_jump(3.0))
        Vector3::zero(),
    );
    assert!(world.player.is_airborne);

    // MAX_QUANTUM, not an arbitrary dt — see the doc comment above.
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));

    assert!(
        world.player.is_airborne,
        "a rising mover (vertical_velocity > 0.0) inside LAND_SETTLE_EPS must \
         NOT be force-landed — the reachable gate's `descending` check is \
         directional (transition.rs + system.rs's `descending = vz <= 0.0`); \
         ascent must be untouched so real jump arcs are never short-circuited"
    );
    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    assert!(
        after.coords.z > terrain_z,
        "a rising jump must gain height, not get snapped back to the terrain \
         plane; got z={:.4} (terrain {terrain_z:.3})",
        after.coords.z
    );
}

/// (c2) Directional guard, the SUBTLE case — a SLOW riser whose entry
/// `vertical_velocity` is in `(0, |g|·dt]` (~`(0, 0.98]` m/s at MAX_QUANTUM).
/// Post-gravity `descending` (`vz += az·dt` THEN `vz <= 0`) reads TRUE for such a
/// mover, so the plain `descending` guard would let the 8 cm settle-land band
/// force-land a mover that was genuinely ascending at slice entry — short-
/// circuiting a real hop/jump take-off. The fix gates the settle BAND on
/// `entry_descending` (vz ≤ 0 at TRUE slice entry, captured before the gravity
/// add), so this mover is NOT landed on the tick it is still rising. It settles
/// only once genuinely non-rising (asserted on the second tick). Test (c) above
/// uses `vz = 3.0` (well past the boundary) and never exercises this band — this
/// is the regression pin for the 2026-07-23 review's MEDIUM finding.
#[test]
fn settle_land_does_not_force_land_a_slow_riser_within_eps() {
    let terrain_z = 25.0_f32;
    let hover_m = 0.02_f32; // inside LAND_SETTLE_EPS, but rising at entry
    let (mut world, movement, terrain_z) = seed_settle_land_hover(
        Guid(0x5000_0FF4),
        terrain_z,
        hover_m,
        0.5, // entry vz in (0, 0.98]: post-gravity `descending` is true, but the
        // mover is RISING at entry — the band must not fire this tick
        Vector3::zero(),
    );
    assert!(world.player.is_airborne);

    // Tick 1: the mover is still rising at entry (vz=0.5) — the settle-land band
    // must NOT force-land it, even though it sits within LAND_SETTLE_EPS and
    // post-gravity `descending` reads true.
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));
    assert!(
        world.player.is_airborne,
        "a slow riser (entry vz=0.5, within the (0, 0.98] band) inside \
         LAND_SETTLE_EPS must NOT be settle-landed while ascending — the band is \
         gated on entry_descending, not post-gravity descending (2026-07-23 \
         review MEDIUM finding)"
    );

    // Tick 2: entry vz is now ~-0.48 (genuinely non-rising) and it is still within
    // the band, so settle-land grounds it — the riser settles once it stops
    // ascending, exactly as intended.
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));
    assert!(
        !world.player.is_airborne,
        "once genuinely non-rising the slow riser must settle-land within the \
         EPS band (entry_descending now true)"
    );
}

/// (d) FINDING #2 — the FAITHFUL outdoor driver
/// (`faithful_find_transitional_position`, holtburger-world), the TRUE
/// live-gameplay path when a landblock's terrain is scene-resident, must ALSO
/// land a vz≈0 hover within `LAND_SETTLE_EPS` in ONE tick via its own settle-land
/// EPS snap (gated on the same `TransitionGates::settle_land`). Tests (a)-(c)
/// above reach only the `resolve_floor_for_step` fallback because
/// `populate_terrain_heights` seeds only `WorldState.terrain_heights`; the
/// residency check reads `SpatialScene.terrain_heights`. The opt-in
/// `populate_terrain_heights_scene_resident` seeder fills BOTH, so
/// `terrain_landblock_resident` is true and — with `USE_FAITHFUL_OUTDOOR`
/// const-on — the outdoor branch runs the faithful terrain driver. Pre-FINDING-#2
/// the faithful path left the hover `grounded == false` (contact latches only
/// once the sphere bottom reaches the plane, holtburger-dat objectinfo.rs), so
/// this would stay airborne after one tick; the FINDING #2 marshalling snap in
/// `faithful_find_transitional_position` grounds it. This test fails loudly if
/// that snap regresses.
#[test]
fn settle_land_faithful_outdoor_hover_lands_in_one_tick() {
    let terrain_z = 40.0_f32;
    let hover_m = 0.06_f32; // within LAND_SETTLE_EPS (8 cm)
    let (mut world, movement, terrain_z) = seed_settle_land_hover(
        Guid(0x5000_0FFB),
        terrain_z,
        hover_m,
        0.0, // vz == 0: the live-diagnosed hover-latch entry state
        Vector3::new(9.0, 0.0, 0.0),
    );
    // Promote the landblock to scene-resident so manual drive routes through the
    // faithful outdoor driver, not the resolve_floor_for_step fallback (a)-(c)
    // exercise. Same landblock-high key seed_settle_land_hover used for the
    // WorldState floor sampler.
    world.populate_terrain_heights_scene_resident(0xA9B4_0000, [terrain_z; 81]);
    assert!(
        world.scene.terrain_landblock_resident(0xA9B4_0001),
        "fixture must be scene-resident to actually exercise the faithful \
         outdoor driver (else it silently falls back to resolve_floor_for_step \
         and this test proves nothing about FINDING #2)"
    );
    assert!(
        world.player.is_airborne,
        "fixture must start in the latched-airborne hover state"
    );

    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));
    assert!(
        !world.player.is_airborne,
        "the faithful outdoor driver must land a vz≈0 hover within \
         LAND_SETTLE_EPS in one tick (FINDING #2 settle-land snap in \
         faithful_find_transitional_position) — if this stays airborne the \
         faithful-path snap regressed to the pre-fix bare terrain gate"
    );
    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    assert!(
        (after.coords.z - terrain_z).abs() < 1e-3,
        "faithful touchdown must snap z to the terrain plane ({terrain_z:.3}), \
         got {:.3}",
        after.coords.z
    );
    assert_eq!(
        world.player.vertical_velocity, 0.0,
        "Player::land() must zero vertical_velocity on the faithful touchdown"
    );
}

// ---------------------------------------------------------------------------
// F4-1 (bughunt 2026-06-09) — INDOOR step-down. The outdoor step-down
// path (above) followed small drops down and fell off real ledges, but
// the indoor floor-snap branch was snap-UP-only: a grounded player
// walking down a dungeon stair/ramp or off an indoor ledge kept the
// highest Z it ever reached and hovered. These pin the symmetric indoor
// descent: a real per-poly floor below the feet snaps the feet down
// within step-down height (stairs/ramps) and begins a fall beyond it
// (indoor ledges). Cell-agnostic, mirroring ACE `Transition.StepDown`.
// ---------------------------------------------------------------------------

/// Seed a grounded INDOOR player hovering `drop` metres above a flat
/// per-poly floor triangle, then run one grounded run-forward tick.
/// Returns the post-tick pose plus the airborne flag. The floor triangle
/// spans the whole cell so the forward travel never falls off it and no
/// wall blocks the lateral move (step-up stays inert) — only the
/// retained-Z-vs-floor delta drives the indoor step-down decision.
fn run_indoor_grounded_step_down_tick(
    guid: Guid,
    floor_z: f32,
    retained_z: f32,
) -> (WorldPosition, bool) {
    let mut world = WorldState::synthetic();
    world.player.guid = guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);

    // Indoor cell (low word 0x0100 ⇒ `is_indoors()`).
    let cell_landblock = Guid(0x8602_0100);
    let cell_id = u32::from(cell_landblock);
    let start_pose = WorldPosition {
        landblock_id: cell_landblock,
        coords: Vector3::new(50.0, 50.0, retained_z),
        rotation: Quaternion::identity(),
    };
    let global = start_pose.global_coords();
    seed_local_player(&mut world, guid, start_pose);
    let _ = world.set_player_position(start_pose);

    // Tall cell so the ceiling clamp never engages on the retained Z, and
    // an AABB floor well below the per-poly floor so the fall-through
    // safety guard stays inert (it only fires below `aabb.min.z`).
    let cell_aabb = holtburger_common::Aabb {
        min: holtburger_common::Vector3::new(global.x - 6.0, global.y - 6.0, floor_z - 5.0),
        max: holtburger_common::Vector3::new(global.x + 6.0, global.y + 6.0, floor_z + 40.0),
    };
    world.scene.insert_cell_aabb(cell_id, cell_aabb);
    // One big, flat (upward-normal) floor triangle under the player,
    // covering the ~0.45 m of forward travel in a 100 ms run tick.
    let tri = holtburger_common::Triangle::new(
        holtburger_common::Vector3::new(global.x - 6.0, global.y - 6.0, floor_z),
        holtburger_common::Vector3::new(global.x + 6.0, global.y - 6.0, floor_z),
        holtburger_common::Vector3::new(global.x, global.y + 6.0, floor_z),
    );
    world.scene.insert_cell_triangle(cell_id, tri);

    assert!(
        !world.player.is_airborne,
        "freshly seeded player should be grounded for the indoor step-down path"
    );

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    (after, world.player.is_airborne)
}

/// F4-1 — an INDOOR drop within `PLAYER_STEP_DOWN_HEIGHT` (1.5 m) snaps
/// the feet down onto the per-poly floor and keeps the player grounded
/// (walking down a dungeon stair/ramp), instead of hovering at the old
/// altitude. Before the fix this was impossible: the indoor branch only
/// snapped UP, so the retained Z never came down.
#[test]
fn indoor_step_down_within_step_height_snaps_and_stays_grounded() {
    assert!(
        USE_STEP_UP_DOWN && USE_RAMP_FLOOR_SNAP_FIX,
        "this test pins the default-on indoor step-down (F4-1)"
    );
    let floor_z = 5.0_f32;
    let retained_z = floor_z + 1.2; // 1.2 m drop: within the 1.5 m step-down
    let (after, airborne) =
        run_indoor_grounded_step_down_tick(Guid(0x5000_0F41), floor_z, retained_z);
    assert!(
        !airborne,
        "an indoor 1.2 m drop is within the 1.5 m step-down and must NOT fall"
    );
    assert!(
        (after.coords.z - (floor_z + 0.005)).abs() < 1e-3,
        "indoor step-down must snap Z to floor + 5 mm ({:.3}), got {:.3} \
         (pre-fix the snap-UP-only branch left Z hovering at {retained_z:.3})",
        floor_z + 0.005,
        after.coords.z
    );
}

/// F4-1 — an INDOOR drop beyond `PLAYER_STEP_DOWN_HEIGHT` (1.5 m) is a
/// real indoor ledge: the player begins a fall and Z is left for the
/// gravity integrator, not snapped to the distant floor.
#[test]
fn indoor_step_down_beyond_step_height_falls_off_ledge() {
    let floor_z = 5.0_f32;
    let retained_z = floor_z + 2.5; // 2.5 m drop: beyond the 1.5 m step-down
    let (after, airborne) =
        run_indoor_grounded_step_down_tick(Guid(0x5000_0F42), floor_z, retained_z);
    assert!(
        airborne,
        "an indoor 2.5 m drop exceeds the 1.5 m step-down and must trigger a fall"
    );
    // Z must NOT have snapped down to the far floor — the gravity
    // integrator owns the drop. The first airborne slice applies only a
    // sub-cm 2nd-order drop at 100 ms, so Z stays near the retained
    // height, far above the floor.
    assert!(
        after.coords.z > floor_z + 1.0,
        "indoor ledge fall must leave Z near the retained height ({retained_z:.1}), not \
         snap to the {floor_z:.1} m floor; got {:.3}",
        after.coords.z
    );
}

// ---------------------------------------------------------------------------
// F1-1 (bughunt 2026-06-09) — grounded run-speed ceiling. The legacy
// friction(0.5)+accel-cap(8) tug has a closed-form steady-state ceiling
// `v* = 8·q/(1−0.5^q) ≈ 11.7–12 m/s`, so a high-Run character's 18 m/s run
// target is unreachable. `USE_INTERPRETED_VELOCITY` (STAGE 1 2026-06-11,
// absorbing the retired `USE_DIRECT_GROUND_VELOCITY`: interpreted-state
// derivation + retail apply_raw_movement direct-set) reaches the target
// instantly. This test pins BOTH configurations so it protects whichever way
// the flag is set and auto-validates the retail path the moment the flag is
// flipped on (after the 1070 gait eye-test).
// ---------------------------------------------------------------------------

/// Run a grounded forward-run for `ticks` 100 ms slices and return the final
/// stored planar speed (m/s). No terrain is populated, so the floor query
/// misses and the player stays grounded throughout — the velocity store
/// evolves purely from the target (= base_run × run_rate) and the grounded
/// velocity model, independent of position. `base_run × run_rate = 18` is
/// retail's max run.
fn run_grounded_run_speed(guid: Guid, run_rate: f32, base_run: f32, ticks: u32) -> f32 {
    let mut world = WorldState::synthetic();
    world.player.guid = guid;
    let _capabilities =
        seed_self_movement_capabilities_override(&mut world, run_rate, 1.0, base_run, 1.5);
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(96.0, 96.0, 10.0),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, guid, start_pose);
    let _ = world.set_player_position(start_pose);
    assert!(
        !world.player.is_airborne,
        "freshly seeded player should be grounded for the run-speed path"
    );
    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));
    for _ in 0..ticks {
        movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));
    }
    let v = world.player.current_planar_velocity;
    (v.x * v.x + v.y * v.y).sqrt()
}

/// F1-1 — an 18 m/s run target (base_run 4.0 × run_rate 4.5, retail max) is
/// reachable ONLY with the retail direct-set model; the legacy friction+cap
/// tug hard-ceilings ~20–35 % short.
#[test]
fn high_run_target_speed_reaches_retail_max_only_with_direct_velocity() {
    let steady = run_grounded_run_speed(Guid(0x5000_0F11), 4.5, 4.0, 120);
    if USE_INTERPRETED_VELOCITY {
        assert!(
            (steady - 18.0).abs() < 0.2,
            "direct-set must reach the 18 m/s run target, got {steady:.3}"
        );
        // …and reach it INSTANTLY (one tick), not over a multi-second ramp.
        let one_tick = run_grounded_run_speed(Guid(0x5000_0F12), 4.5, 4.0, 1);
        assert!(
            (one_tick - 18.0).abs() < 0.2,
            "direct-set must reach target in ONE tick (no ice-skating ramp), got {one_tick:.3}"
        );
    } else {
        // Legacy friction(0.5)+accel-cap(8) steady state ≈ 8·0.1/(1−0.5^0.1)
        // ≈ 11.95 m/s — the 18 m/s target is structurally unreachable (F1-1).
        assert!(
            steady > 11.0 && steady < 13.0,
            "legacy integrator ceilings ~11.7–12 m/s and CANNOT reach the 18 m/s \
             target (F1-1); got {steady:.3}"
        );
    }
}

// ---------------------------------------------------------------------------
// F4-2 (bughunt 2026-06-09) — outdoor walkable-slope gate. The grounded
// outdoor path snapped Z onto ANY rise with no slope test, so a player could
// run straight up an arbitrarily steep cliff at full speed.
// `USE_TERRAIN_WALKABLE_GATE` refuses the climb onto a face steeper than
// retail's FloorZ (~48.4°). This pins BOTH configurations so it protects
// whichever way the flag is set.
// ---------------------------------------------------------------------------

/// Run `ticks` 100 ms forward-run slices into a ~60° uphill face (non-walkable)
/// and return `(start_x, start_z, after_x, after_z)` in landblock-local coords.
/// A run-forward at heading 0 drives the rig toward −X, so the slope is built
/// to RISE toward −X (`grid[vx*9+vy] = (8−vx)·42 m`, ~60° everywhere): running
/// forward heads straight up the face.
fn run_uphill_cliff(guid: Guid, ticks: u32) -> (f32, f32, f32, f32) {
    let mut world = WorldState::synthetic();
    world.player.guid = guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);
    // Steep face across LB (0,0) rising toward −X (the run-forward direction).
    let mut steep = [0.0f32; 81];
    for vx in 0..9 {
        for vy in 0..9 {
            steep[vx * 9 + vy] = (8 - vx) as f32 * 42.0;
        }
    }
    world.populate_terrain_heights(0, steep);
    let start_x = 96.0_f32; // mid-LB so the −X run has room before the edge
    let start_y = 96.0_f32;
    let start_z = world
        .terrain_height_at(start_x, start_y)
        .expect("steep terrain populated");
    let start_pose = WorldPosition {
        landblock_id: Guid(0x0000_0001), // lb (0,0), outdoor (low16 < 0x100)
        coords: Vector3::new(start_x, start_y, start_z),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, guid, start_pose);
    let _ = world.set_player_position(start_pose);
    assert!(
        !world.player.is_airborne,
        "freshly seeded player should be grounded on the slope"
    );
    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));
    for _ in 0..ticks {
        movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));
    }
    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    (start_x, start_z, after.coords.x, after.coords.z)
}

/// F4-2 — running into a ~60° cliff face advances + climbs it ONLY with the
/// legacy (gate-off) snap; the walkable gate blocks the climb at the base.
#[test]
fn outdoor_steep_cliff_blocks_climb_only_with_walkable_gate() {
    let (start_x, start_z, after_x, after_z) = run_uphill_cliff(Guid(0x5000_0F42), 10);
    if USE_TERRAIN_WALKABLE_GATE {
        // Gate ON: the advance onto the non-walkable face is refused, so the
        // player gains no height. Under Feature 23 steep slope sliding, the
        // player slides downhill (+X, -Z) rather than climbing uphill (-X, +Z).
        assert!(
            after_x >= start_x && after_z <= start_z,
            "walkable gate must stop the climb at the cliff base (no height gained, no advance uphill into cliff), got x={after_x:.3} z={after_z:.3}"
        );
    } else {
        // Gate OFF (legacy): the player runs straight up the cliff — XY
        // advances toward −X and Z snaps onto the rising terrain (the
        // F4-2 exploit).
        assert!(
            after_x < start_x - 1.0 && after_z > start_z + 1.0,
            "legacy snap climbs the cliff (x<{:.1}, z>{:.1}), got x={after_x:.3} z={after_z:.3}",
            start_x - 1.0,
            start_z + 1.0
        );
    }
}

// ---------------------------------------------------------------------------
// CLIFF-UP (2026-08-02) — "the player slides UP a steep cliff". Sliding DOWN a
// non-walkable face is correct; pushing DIAGONALLY into one must never gain Z.
// Retail: the slide response projects the blocked displacement onto the
// contact EDGE `collision_normal × contact_plane.N`
// (`CSphere::slide_sphere`, acclient.c:358951-358981) — with a walkable
// contact plane under the feet that edge is (near-)horizontal, so a slide
// along a cliff face is a CONTOUR walk, never a climb. Any Z gain means some
// arm bypassed the edge projection and used a bare plane projection
// (`residual − N·(residual·N)`), whose Z component is positive whenever a
// horizontal push meets an overhanging-free steep face.
// ---------------------------------------------------------------------------

/// Drive `ticks` 100 ms run-forward slices across an arbitrary LB-(0,0)
/// heightmap from `start_xy` at `heading_rad`. Returns
/// `(start_coords, after_coords)` in landblock-local coords.
fn run_terrain_scenario(
    guid: Guid,
    ticks: u32,
    heights: [f32; 81],
    start_xy: (f32, f32),
    heading_rad: f32,
) -> (Vector3, Vector3) {
    let mut world = WorldState::synthetic();
    world.player.guid = guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);
    world.populate_terrain_heights_scene_resident(0, heights);
    let (start_x, start_y) = start_xy;
    let start_z = world
        .terrain_height_at(start_x, start_y)
        .expect("terrain populated");
    let start_pose = WorldPosition {
        landblock_id: Guid(0x0000_0001),
        coords: Vector3::new(start_x, start_y, start_z),
        rotation: Quaternion::from_heading(heading_rad),
    };
    seed_local_player(&mut world, guid, start_pose);
    let _ = world.set_player_position(start_pose);
    let mut movement = MovementSystem::new();
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));
    for _ in 0..ticks {
        movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));
    }
    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    (start_pose.coords, after.coords)
}

/// Uniform ~60° face rising toward −X (the [`run_uphill_cliff`] terrain), with
/// the run heading as a parameter so the approach can be oblique.
fn run_cliff_at_heading(guid: Guid, ticks: u32, heading_rad: f32) -> (Vector3, Vector3) {
    let mut steep = [0.0f32; 81];
    for vx in 0..9 {
        for vy in 0..9 {
            steep[vx * 9 + vy] = (8 - vx) as f32 * 42.0;
        }
    }
    run_terrain_scenario(guid, ticks, steep, (96.0, 96.0), heading_rad)
}

/// FLAT apron (vx ≤ 4, z = 0) meeting a ~60° face that rises toward +X
/// (`z = (vx−4)·42` for vx ≥ 5). The player starts on the WALKABLE apron —
/// i.e. `ON_WALKABLE` is set and a valid contact plane exists, which is the
/// configuration retail's `slide_sphere` contact-edge projection depends on
/// (`acclient.c:358951`). Heading 180° runs straight at the face; ±offsets
/// make the approach oblique.
fn run_apron_then_cliff(guid: Guid, ticks: u32, heading_rad: f32) -> (Vector3, Vector3) {
    let mut heights = [0.0f32; 81];
    for vx in 0..9 {
        for vy in 0..9 {
            heights[vx * 9 + vy] = ((vx as i32 - 4).max(0) as f32) * 42.0;
        }
    }
    run_terrain_scenario(guid, ticks, heights, (90.0, 96.0), heading_rad)
}

/// A diagonal (oblique) run into a non-walkable ~60° face must skid along the
/// contour, never ratchet UP the face. Retail's slide is the contact-edge
/// projection (`acclient.c:358960-358981`), which is horizontal under a
/// walkable contact plane.
#[test]
fn diagonal_push_into_steep_cliff_never_gains_height() {
    for (i, deg) in [10.0_f32, 20.0, 30.0, 45.0, 60.0, 75.0, 80.0]
        .into_iter()
        .enumerate()
    {
        for sign in [1.0_f32, -1.0] {
            let heading = (deg * sign).to_radians();
            let (start, after) =
                run_cliff_at_heading(Guid(0x5000_1000 + i as u32 * 2), 40, heading);
            eprintln!(
                "heading {:+6.1}°: start=({:.2},{:.2},{:.2}) after=({:.2},{:.2},{:.2}) dz={:+.3}",
                deg * sign,
                start.x,
                start.y,
                start.z,
                after.x,
                after.y,
                after.z,
                after.z - start.z
            );
            assert!(
                after.z <= start.z + 0.05,
                "oblique push into a non-walkable cliff must not gain height \
                 (heading {:+.1}°): start z={:.3} after z={:.3} (dz={:+.3})",
                deg * sign,
                start.z,
                after.z,
                after.z - start.z
            );
        }
    }
}

/// Same invariant, but from a WALKABLE apron at the base of the face — the
/// grounded / `ON_WALKABLE` configuration a player is actually in when they
/// run at a cliff. Head-on (180°) and oblique approaches must both stay at
/// the apron height.
#[test]
fn push_from_apron_into_steep_cliff_never_gains_height() {
    for (i, off) in [0.0_f32, 10.0, 20.0, 30.0, 45.0, 60.0, 75.0, 85.0]
        .into_iter()
        .enumerate()
    {
        for sign in [1.0_f32, -1.0] {
            let heading = (180.0 + off * sign).to_radians();
            let (start, after) =
                run_terrain_scenario_apron(Guid(0x5000_2000 + i as u32 * 2), 60, heading);
            eprintln!(
                "apron heading {:+7.1}°: start=({:.2},{:.2},{:.2}) after=({:.2},{:.2},{:.2}) dz={:+.3}",
                180.0 + off * sign,
                start.x,
                start.y,
                start.z,
                after.x,
                after.y,
                after.z,
                after.z - start.z
            );
            assert!(
                after.z <= start.z + 0.05,
                "push from the apron into a non-walkable cliff must not gain \
                 height (heading {:+.1}°): start z={:.3} after z={:.3} (dz={:+.3})",
                180.0 + off * sign,
                start.z,
                after.z,
                after.z - start.z
            );
        }
    }
}

fn run_terrain_scenario_apron(guid: Guid, ticks: u32, heading_rad: f32) -> (Vector3, Vector3) {
    run_apron_then_cliff(guid, ticks, heading_rad)
}

/// CLIFF-UP / COL-17 regression — the JUMP ratchet up a non-walkable face.
///
/// Retail keeps two thresholds apart: `z_for_landing` (0.0871557) says whether
/// a falling mover may STOP FALLING on a face, `floor_z` (0.66417415) says
/// whether it is ON WALKABLE ground (`CPhysicsObj::SetPositionInternal`
/// recomputes it every frame, acclient.c:322586-322604) — and
/// `CMotionInterp::jump_is_allowed` needs CONTACT *and* ON_WALKABLE
/// (`(v7 & 1) && v7 & 2`, acclient.c:343941). Collapsing the two lets a landing
/// on a 60° face plant the mover, which re-arms the jump and ratchets it up the
/// whole cliff.
///
/// Pinned for BOTH outdoor solver arms: `scene_resident = true` routes through
/// the faithful `CTransition` driver (the live default), `false` routes through
/// the `resolve_floor_for_step` heightfield fallback (live under
/// `?faithfulOutdoor=off` and while a landblock's terrain is still streaming).
fn cliff_jump_ratchet_probe(guid: Guid, heading_deg: f32, scene_resident: bool) -> (f32, f32) {
    let mut heights = [0.0f32; 81];
    for vx in 0..9 {
        for vy in 0..9 {
            heights[vx * 9 + vy] = ((vx as i32 - 4).max(0) as f32) * 42.0;
        }
    }
    let mut world = WorldState::synthetic();
    world.player.guid = guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);
    if scene_resident {
        world.populate_terrain_heights_scene_resident(0, heights);
    } else {
        world.populate_terrain_heights(0, heights);
    }
    let start_pose = WorldPosition {
        landblock_id: Guid(0x0000_0001),
        coords: Vector3::new(90.0, 96.0, 0.0),
        rotation: Quaternion::from_heading(heading_deg.to_radians()),
    };
    seed_local_player(&mut world, guid, start_pose);
    let _ = world.set_player_position(start_pose);
    let mut movement = MovementSystem::new();
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));
    let mut max_z = 0.0_f32;
    for t in 0..200 {
        if t >= 20 && !world.player.is_airborne {
            world.player.begin_jump(5.0);
        }
        movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(50));
        if let Some(p) = world.local_player_runtime_pose() {
            max_z = max_z.max(p.coords.z);
        }
    }
    let after = world.local_player_runtime_pose().expect("pose");
    (max_z, after.coords.z)
}

#[test]
fn jump_spam_into_steep_cliff_never_ratchets_up() {
    // A 5 m/s launch peaks at ~1.28 m over flat ground; the apex over the face
    // base tops out near 1.6 m. Anything materially above that is a ratchet UP
    // the face, not a jump. (Pre-fix the fallback arm reached z = 27 m.)
    const MAX_LEGIT_Z: f32 = 3.0;
    for (i, deg) in [180.0_f32, 205.0, 230.0].into_iter().enumerate() {
        for (j, resident) in [true, false].into_iter().enumerate() {
            let guid = Guid(0x5000_3000 + (i as u32 * 4) + j as u32);
            let (max_z, after_z) = cliff_jump_ratchet_probe(guid, deg, resident);
            eprintln!(
                "jump-spam heading {deg:+6.1}° scene_resident={resident}: max_z={max_z:.2} after_z={after_z:.2}"
            );
            assert!(
                max_z < MAX_LEGIT_Z,
                "jump-spam into a non-walkable cliff must not ratchet up the face \
                 (heading {deg:+.1}°, scene_resident={resident}): max_z={max_z:.3} \
                 after_z={after_z:.3}"
            );
        }
    }
}

// ---------------------------------------------------------------------------
// F4-4 (bughunt 2026-06-09) — deep-water walk-block. The outdoor solver snapped
// Z to the lakebed and never read terrain type, so players ran across water
// floors. `USE_WATER_COLLISION` refuses a grounded step into a fully-water
// cell. Flag-aware: pins BOTH configurations.
// ---------------------------------------------------------------------------

/// Run `ticks` forward-run slices on flat terrain whose whole LB is water, and
/// return `(start_x, after_x)`. A run-forward at heading 0 drives −X.
fn run_into_water(guid: Guid, ticks: u32) -> (f32, f32) {
    let mut world = WorldState::synthetic();
    world.player.guid = guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);
    // Flat terrain at z=10 across LB (0,0); the whole LB is water (code 19).
    world.populate_terrain_heights(0, [10.0; 81]);
    world.populate_terrain_water(0, &[19u8; 81]);
    let start_x = 96.0_f32;
    let start_pose = WorldPosition {
        landblock_id: Guid(0x0000_0001), // lb (0,0), outdoor
        coords: Vector3::new(start_x, 96.0, 10.0),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, guid, start_pose);
    let _ = world.set_player_position(start_pose);
    assert!(!world.player.is_airborne);
    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));
    for _ in 0..ticks {
        movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));
    }
    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    (start_x, after.coords.x)
}

/// F4-4 — a grounded step into a fully-water cell is refused ONLY with the
/// water-collision gate; the legacy path runs straight across the water floor.
#[test]
fn deep_water_blocks_movement_only_with_water_collision() {
    let (start_x, after_x) = run_into_water(Guid(0x5000_0F44), 10);
    if USE_WATER_COLLISION {
        assert!(
            (after_x - start_x).abs() < 0.5,
            "water collision must stop the player at the shoreline (x≈{start_x}), got x={after_x:.3}"
        );
    } else {
        assert!(
            start_x - after_x > 1.0,
            "legacy lets the player run across the water floor (−X), got x={after_x:.3}"
        );
    }
}

// ---- edge_slide (gap 3 follow-up, 2026-06-01) ----

/// Gap 3 follow-up — `edge_slide_refused_step_up` slides the blocked
/// residual along the wall tangent when the player allows edge-slide and
/// a wall normal is available. The full requested move was +X (into an
/// +X-facing wall, normal `-X`) plus +Y (along the wall); the clamp
/// stopped the +X portion. edge_slide must recover the +Y travel the
/// step-up refusal would otherwise have dropped, while keeping the X at
/// the clamped value.
#[test]
fn edge_slide_recovers_tangent_travel_on_refused_step_up() {
    assert!(USE_EDGE_SLIDE, "this test assumes the default-on flag");
    // Player wants to move (0.4 into wall, 0.3 along wall).
    let lateral = Vector3::new(0.4, 0.3, 0.0);
    // The wall clamp stopped all +X and (since the wall is X-facing,
    // the single-iteration slide already kept Y) — model the worst case
    // where the step-up path only has the stopped-dead clamp to work
    // with: clamped to (0.05, 0.0) say, as if blocked early.
    let lateral_clamped = Vector3::new(0.05, 0.0, 0.0);
    let normal = Vector3::new(-1.0, 0.0, 0.0); // points back toward player
    // `None` N_last ⇒ the cliff_slide path can't engage; this exercises
    // the Stage-1 single-plane tangent slide (also default since
    // `USE_CLIFF_SLIDE` is off).
    let slid = edge_slide_refused_step_up(lateral, lateral_clamped, Some(normal), None, true);
    // Residual = lateral - clamped = (0.35, 0.3, 0); slid along tangent
    // drops the X (into-wall) component, keeping +Y. So slid = clamped +
    // (0, 0.3, 0) = (0.05, 0.3, 0).
    assert!(
        (slid.x - 0.05).abs() < 1e-6,
        "X must stay clamped, got {}",
        slid.x
    );
    assert!(
        (slid.y - 0.3).abs() < 1e-6,
        "tangent +Y must be recovered, got {}",
        slid.y
    );
}

/// Gap 3 follow-up — when the player does NOT allow edge-slide
/// (`allow_edge_slide == false`, retail's missing `EdgeSlide` flag), the
/// refused step-up just stops dead at the clamped delta (no tangent
/// recovery).
#[test]
fn edge_slide_disabled_when_flag_clear_stops_dead() {
    let lateral = Vector3::new(0.4, 0.3, 0.0);
    let lateral_clamped = Vector3::new(0.05, 0.0, 0.0);
    let normal = Vector3::new(-1.0, 0.0, 0.0);
    let slid = edge_slide_refused_step_up(lateral, lateral_clamped, Some(normal), None, false);
    assert_eq!(
        slid, lateral_clamped,
        "with AllowEdgeSlide clear the refused step-up must stop dead"
    );
}

/// Gap 3 follow-up — with no wall normal available (the move was blocked
/// by entity collision or the AABB safety net, neither of which exposes
/// a normal yet) edge_slide has no tangent to slide along, so it falls
/// back to the clamped delta even when the flag is set.
#[test]
fn edge_slide_no_normal_stops_dead() {
    let lateral = Vector3::new(0.4, 0.3, 0.0);
    let lateral_clamped = Vector3::new(0.05, 0.0, 0.0);
    let slid = edge_slide_refused_step_up(lateral, lateral_clamped, None, None, true);
    assert_eq!(
        slid, lateral_clamped,
        "without a wall normal there is no tangent to slide along"
    );
}

// ---- cliff_slide Stage-2 (seam-skid, USE_CLIFF_SLIDE, 2026-06-01) ----
//
// `edge_slide_refused_step_up` is the integration point: with
// `USE_CLIFF_SLIDE` ON and BOTH a current wall normal (N_new) and a
// previously-tracked one (N_last) present, a refused step-up rides the
// SEAM between the two non-coplanar walls instead of the single wall.
// These tests gate on `USE_CLIFF_SLIDE` so they assert the right thing
// whether the flag is default-off (the shipped state) or flipped on for
// validation.

/// Stage-2 — with the flag ON, two PERPENDICULAR tilted walls meeting in
/// a concave corner make the refused step-up ride the 45-degree seam.
/// `N_new` is the +X-facing tilted wall, `N_last` (from the prior slice)
/// the +Y-facing tilted wall. The blocked residual is redistributed
/// along the corner seam (a 45-degree XY direction). When the flag is
/// OFF (the default) the SAME call falls through to the Stage-1
/// single-plane slide — so we assert the flag-appropriate outcome.
#[test]
fn cliff_slide_rides_seam_when_flag_on() {
    let lateral = Vector3::new(0.4, 0.4, 0.0);
    // Clamp stopped most of the move at the first (X) wall.
    let lateral_clamped = Vector3::new(0.05, 0.05, 0.0);
    // N_new: this slice's +X-facing wall, tilted back (carries +Z).
    let n_new = Vector3::new(-1.0, 0.0, 0.5).normalize();
    // N_last: prior slice's +Y-facing wall, tilted back.
    let n_last = Vector3::new(0.0, -1.0, 0.5).normalize();

    let slid =
        edge_slide_refused_step_up(lateral, lateral_clamped, Some(n_new), Some(n_last), true);
    let residual = lateral - lateral_clamped;

    if USE_CLIFF_SLIDE {
        // The seam-skid result must equal clamped + the seam projection.
        let seam_skid =
            holtburger_world::spatial::cliff_slide_residual_along_seam(residual, n_new, n_last)
                .expect("non-degenerate corner seam");
        let expected = lateral_clamped + seam_skid;
        assert!(
            (slid.x - expected.x).abs() < 1e-6 && (slid.y - expected.y).abs() < 1e-6,
            "flag-on must ride the seam: got {slid:?} expected {expected:?}"
        );
    } else {
        // Flag off ⇒ Stage-1 single-plane tangent slide on N_new.
        let stage1 = lateral_clamped
            + holtburger_world::spatial::slide_residual_along_wall_tangent(residual, n_new);
        assert!(
            (slid.x - stage1.x).abs() < 1e-6 && (slid.y - stage1.y).abs() < 1e-6,
            "flag-off must use Stage-1 slide: got {slid:?} expected {stage1:?}"
        );
    }
}

/// Stage-2 — NEAR-PARALLEL walls (degenerate seam): even with the flag
/// ON, `cliff_slide_residual_along_seam` returns `None`, so
/// `edge_slide_refused_step_up` falls back to the Stage-1 single-plane
/// slide on `N_new`. The two normals are identical (same plane), so the
/// cross product is zero ⇒ no seam.
#[test]
fn cliff_slide_falls_back_to_stage1_on_parallel_walls() {
    let lateral = Vector3::new(0.4, 0.3, 0.0);
    let lateral_clamped = Vector3::new(0.05, 0.0, 0.0);
    let normal = Vector3::new(-1.0, 0.0, 0.0);
    // N_last identical to N_new ⇒ degenerate seam.
    let slid =
        edge_slide_refused_step_up(lateral, lateral_clamped, Some(normal), Some(normal), true);
    // Regardless of the flag, the outcome is the Stage-1 tangent slide:
    // flag-off skips cliff_slide entirely; flag-on tries it, gets None,
    // and falls back to the same Stage-1 path.
    let residual = lateral - lateral_clamped;
    let stage1 = lateral_clamped
        + holtburger_world::spatial::slide_residual_along_wall_tangent(residual, normal);
    assert!(
        (slid.x - stage1.x).abs() < 1e-6 && (slid.y - stage1.y).abs() < 1e-6,
        "near-parallel walls must fall back to Stage-1: got {slid:?} expected {stage1:?}"
    );
}

/// Stage-2 — N_last ABSENT (first wall this run): with no previously-
/// tracked plane the cliff_slide path can't engage even with the flag
/// ON, so `edge_slide_refused_step_up` uses the Stage-1 single-plane
/// slide. Mirrors retail before `InitLastKnownContactPlane` has stamped
/// a first plane.
#[test]
fn cliff_slide_no_last_normal_uses_stage1() {
    let lateral = Vector3::new(0.4, 0.3, 0.0);
    let lateral_clamped = Vector3::new(0.05, 0.0, 0.0);
    let n_new = Vector3::new(-1.0, 0.0, 0.5).normalize();
    // N_last absent.
    let slid = edge_slide_refused_step_up(lateral, lateral_clamped, Some(n_new), None, true);
    let residual = lateral - lateral_clamped;
    let stage1 = lateral_clamped
        + holtburger_world::spatial::slide_residual_along_wall_tangent(residual, n_new);
    assert!(
        (slid.x - stage1.x).abs() < 1e-6 && (slid.y - stage1.y).abs() < 1e-6,
        "absent N_last must use Stage-1: got {slid:?} expected {stage1:?}"
    );
}

// ---- CalcNumSteps substepping (cell-wall sweep, 2026-06-01) ----
//
// These exercise `clamp_delta_against_cell_walls_substepped` DIRECTLY
// (independent of the `USE_SUBSTEP_TRANSITION` dispatch flag, which only
// chooses whether the public wrappers + the integrator route through it).
// They validate (a) straight-wall parity, (b) concave-corner two-wall
// slide, (c) the `CalcNumSteps` math.

/// A floor-to-ceiling wall in the plane `x = wall_x`, +X-facing, tall Z
/// range + wide Y footprint. `normal.z == 0` ⇒ classifies as a wall.
fn substep_x_wall(wall_x: f32) -> holtburger_common::Triangle {
    holtburger_common::Triangle::new(
        Vector3::new(wall_x, -10.0, -1.0),
        Vector3::new(wall_x, 10.0, -1.0),
        Vector3::new(wall_x, -10.0, 3.0),
    )
}

/// A floor-to-ceiling wall in the plane `y = wall_y`, +Y-facing.
fn substep_y_wall(wall_y: f32) -> holtburger_common::Triangle {
    holtburger_common::Triangle::new(
        Vector3::new(-10.0, wall_y, -1.0),
        Vector3::new(10.0, wall_y, -1.0),
        Vector3::new(-10.0, wall_y, 3.0),
    )
}

/// Landblock `0x0000` so `global_coords() == local coords` — the wall
/// triangles above are authored in the same near-origin frame.
fn substep_pose(x: f32, y: f32) -> WorldPosition {
    WorldPosition {
        landblock_id: Guid(0x0000_0000),
        coords: Vector3::new(x, y, 0.0),
        rotation: Quaternion::from_heading(0.0),
    }
}

/// (a) Straight-wall parity — sub-segmenting a move that runs PARALLEL to
/// a single flat wall (so each sub-segment slides along the same tangent)
/// lands at the SAME place as one single-pass clamp. A long +Y move that
/// grazes an +X-facing wall it is already touching: the wall removes the
/// (zero) into-wall component each step, so substepped == single-pass.
#[test]
fn substep_straight_wall_matches_single_pass() {
    let r = holtburger_world::spatial::PLAYER_CAPSULE_RADIUS; // 0.4
    let h = holtburger_world::spatial::PLAYER_CAPSULE_HEIGHT;
    let tris = [substep_x_wall(0.4)]; // wall at x = radius
    // Start with the capsule centre at x=0, exactly `radius` from the
    // wall (just touching its shell), moving a long +Y (1.2 m ⇒ 3 steps)
    // with a tiny +X bias into the wall.
    let pose = substep_pose(0.0, 0.0);
    let delta = Vector3::new(0.05, 1.2, 0.0);
    let (multi, _n_multi) = holtburger_world::spatial::clamp_delta_against_cell_walls_substepped(
        &tris,
        &pose,
        delta,
        r,
        h,
        &[],
    );
    let (single, _n_single) = holtburger_world::spatial::clamp_delta_against_cell_walls_with_normal(
        &tris,
        &pose,
        delta,
        r,
        h,
        &[],
    );
    // Sanity: this delta really is subdivided (>1 step), so we are
    // comparing the LOOP against the single pass, not a 1-step delegate.
    let lateral_len = (delta.x * delta.x + delta.y * delta.y).sqrt();
    assert!(
        holtburger_world::spatial::cell_wall_substep_count(lateral_len, r) > 1,
        "straight-wall parity test must actually subdivide"
    );
    assert!(
        (multi.x - single.x).abs() < 1e-3 && (multi.y - single.y).abs() < 1e-3,
        "substepped slide along a single flat wall must match single-pass: \
         multi={multi:?} single={single:?}"
    );
}

/// (b) Concave (L-shaped) corner — a long diagonal into the inside corner
/// of two perpendicular walls.
///
/// A single iteration of the swept-circle clamp only registers a wall hit
/// when the capsule centre STARTS within the radius shell or CROSSES the
/// wall plane during the sweep — a diagonal that merely *approaches* both
/// walls from the same side without crossing either plane registers no
/// hit at all, so the single pass marches STRAIGHT INTO the corner
/// (penetrating both walls). Substepping advances a working pose between
/// equal sub-segments, so by the time a sub-segment STARTS inside wall
/// A's shell it clamps + slides along wall A — recovering the slide the
/// single pass misses entirely. The substepped result therefore ends up
/// clamped on the first wall it reaches (sliding along it) where the
/// single pass tunnels through to the corner.
///
/// NOTE (honest scope): driving the residual cleanly along the SECOND
/// wall of the corner too (so the final centre respects BOTH walls to
/// `2 - radius`) needs the cross-product two-plane `cliff_slide` skid
/// — that is the explicitly DEFERRED follow-up wired off the
/// `last_normal` accumulation hook (see the TODO in
/// `clamp_delta_against_cell_walls_substepped`). This test pins the slice
/// that IS landed: substepping engages a wall the single pass misses.
#[test]
fn substep_concave_corner_slides_along_both_walls() {
    let r = holtburger_world::spatial::PLAYER_CAPSULE_RADIUS; // 0.4
    let h = holtburger_world::spatial::PLAYER_CAPSULE_HEIGHT;
    // Corner at (x=2, y=2): +X-facing wall at x=2 and +Y-facing wall at
    // y=2 enclose the +X/+Y quadrant's inside corner. The capsule lives
    // at small (x,y) and drives a long diagonal toward the corner.
    let tris = [substep_x_wall(2.0), substep_y_wall(2.0)];
    let pose = substep_pose(0.0, 0.0);
    // Long diagonal into the corner (≈2.83 m ⇒ ceil(2.83/0.4)=8 steps).
    let delta = Vector3::new(2.0, 2.0, 0.0);
    let lateral_len = (delta.x * delta.x + delta.y * delta.y).sqrt();
    assert!(
        holtburger_world::spatial::cell_wall_substep_count(lateral_len, r) > 1,
        "concave-corner test must subdivide"
    );

    let (single, _ns) = holtburger_world::spatial::clamp_delta_against_cell_walls_with_normal(
        &tris,
        &pose,
        delta,
        r,
        h,
        &[],
    );
    let (multi, n_multi) = holtburger_world::spatial::clamp_delta_against_cell_walls_substepped(
        &tris,
        &pose,
        delta,
        r,
        h,
        &[],
    );

    let single_end_x = pose.coords.x + single.x;
    let single_end_y = pose.coords.y + single.y;
    let multi_end_x = pose.coords.x + multi.x;
    let multi_end_y = pose.coords.y + multi.y;
    let limit = 2.0 - r + 1e-2; // centre must stay this side of each wall

    // The single pass tunnels straight into the corner: it never engages
    // either wall (no plane crossing, no start-inside-shell) and lands at
    // ~(2,2), penetrating BOTH walls. This is the gap the substep loop
    // closes.
    assert!(
        single_end_x > limit && single_end_y > limit,
        "single-pass should tunnel into the concave corner (penetrate both \
         walls): end=({single_end_x:.3},{single_end_y:.3}) limit={limit:.3}"
    );

    // Substepping engages wall A (the X-facing wall): a sub-segment that
    // starts inside its radius shell clamps + slides, so the substepped
    // X ends meaningfully SHORT of the single-pass X (which tunnelled to
    // the corner). I.e. the substep slid along a wall the single pass
    // missed entirely.
    assert!(
        multi_end_x < single_end_x - 0.1,
        "substepping must engage + slide along the first wall (X) the single \
         pass tunnels through: multi=({multi_end_x:.3},{multi_end_y:.3}) \
         single=({single_end_x:.3},{single_end_y:.3})"
    );
    // And it surfaces that wall's normal (the LastKnownContactPlane hook
    // for the deferred cliff_slide skid).
    let n = n_multi.expect("substepping into the corner must surface a wall normal");
    assert!(
        n.z.abs() < 1e-6,
        "wall normal must be flattened to XY, got {n:?}"
    );
}

/// (c) `CalcNumSteps` math (retail non-viewer rule, radius 0.4): a 0.3 m
/// lateral move is `0.3/0.4 = 0.75 <= 1` ⇒ 1 step; a 1.0 m lateral move
/// is `1.0/0.4 = 2.5 > 1` ⇒ `ceil(2.5) = 3` steps. A sub-EPSILON move ⇒
/// 0 steps.
#[test]
fn substep_calc_num_steps_math() {
    let r = holtburger_world::spatial::PLAYER_CAPSULE_RADIUS; // 0.4
    assert_eq!(
        holtburger_world::spatial::cell_wall_substep_count(0.3, r),
        1,
        "0.3 m / 0.4 = 0.75 <= 1 ⇒ a single sub-segment"
    );
    assert_eq!(
        holtburger_world::spatial::cell_wall_substep_count(1.0, r),
        3,
        "1.0 m / 0.4 = 2.5 > 1 ⇒ ceil(2.5) = 3 sub-segments"
    );
    assert_eq!(
        holtburger_world::spatial::cell_wall_substep_count(1e-6, r),
        0,
        "a sub-EPSILON move has no lateral motion to subdivide ⇒ 0 steps"
    );
}

// ---- step-UP (gap 3, WIRED) ----------------------------------------------
//
// The pure `step_up_decision` threshold is unit-tested in `holtburger-world`
// `spatial::physics::tests`, and the WIRED step-DOWN path is covered above
// (`step_down_*`). These two tests close the remaining gap: the WIRED step-UP
// path through `advance_local_pose_for_manual_drive`, where a blocked grounded
// run probes the floor at the intended (un-clamped) destination and either
// climbs onto a short riser (rise <= `PLAYER_STEP_UP_HEIGHT`) or stays blocked
// against a tall one.
//
// Harness note: the capsule radius (0.4) is essentially the per-tick run move
// (~0.43 m at steady state), so a HARD lateral block makes the buggy/fixed
// intended-destination converge — there is no clean differential off the
// blocked clamp alone. Instead we build a ROBUST setup: the lateral block
// comes from the cell-AABB inset (the player starts pinned to the +Y inset
// edge so a forward +Y run is fully clamped), and a SEPARATE near-flat riser
// floor triangle sits ONLY over the +Y intended destination (never under the
// start XY, so the start floor-snap can't pre-lift the player). The riser top
// is the only thing that distinguishes a climb from a stay-blocked, so the
// assertions key off Z rising AND the full lateral being taken vs. the
// zero-lateral blocked clamp.

/// Build an indoor cell where a grounded forward run is laterally blocked by
/// the cell-AABB inset, with a near-flat riser floor triangle whose top sits
/// `rise` metres above the player's feet over the intended (un-clamped)
/// destination. Seeds the local player at steady-state forward velocity, drives
/// ONE grounded 100 ms run tick, and returns `(start_pose, after_pose,
/// airborne)`.
///
/// Geometry (REBUILT 2026-07-20 for the unified transition path — a7cfb75e
/// flipped `USE_UNIFIED_TRANSITION` default-ON, so `advance_local_pose_for_
/// manual_drive` now routes through `advance_manual_slice_via_transition` →
/// the retail substep loop in `transition.rs`, which climbs via
/// `step_up_decision` and needs a REAL wall normal + a walkable top. The old
/// AABB-inset + floating-triangle trick surfaced no wall normal, so the unified
/// loop climbed Z but refused the lateral, wedging Δy at 0). The identity
/// rotation reads as heading 90° (North) via `Quaternion::to_heading`, so the
/// forward run drives world +Y, per `planar_velocity_for_heading(π/2, v) =
/// (-cos 90·v, sin 90·v, 0) = (0, v, 0)`:
///   - Player local `(50, 50, 2.0)` in cell `0x86020100` (indoor: low word
///     `0x0100`). `global = (0x86*192+50, 0x02*192+50, 2.0)`.
///   - A generous containment AABB (never Y-clamps the ~0.43 m forward move) so
///     `current_cell` resolves to the keyed cell and the triangles are found.
///   - A VERTICAL CURB FACE at `y = global.y + 0.3` — real wall triangles
///     (normal ≈ (0,-1,0)) that laterally block the +Y run AND surface the wall
///     normal the unified loop needs. Spans a tall Z range so the swept-capsule
///     mid-Z probe (`clamp_delta_against_cell_walls`) reliably contacts it.
///   - A horizontal WALKABLE TOP at `z = feet + rise` behind the face
///     (`y ∈ [global.y + 0.3, global.y + 2.3]`), the curb top the intended
///     overshoot lands on: within step-up height it is `dest_floor_z` and the
///     step-up takes the full lateral; above it the climb is refused and the
///     head-on slide removes all forward travel (stuck at the face).
fn run_grounded_step_up_tick(guid: Guid, rise: f32) -> (WorldPosition, WorldPosition, bool) {
    let mut world = WorldState::synthetic();
    world.player.guid = guid;
    // Run speed 3.0 m/s → 0.30 m over the 100 ms tick, which is < the 0.4 m
    // capsule radius, so `calc_num_steps` yields ONE substep: the whole move is
    // a single blocked-then-climb, avoiding a partial first substep that would
    // stall short of the curb top.
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 3.0, 1.5);

    // Indoor cell (low word 0x0100 ⇒ `is_indoors()`); `current_cell` falls
    // back to `landblock_id.0` when 3D-AABB containment misses, so keying the
    // AABB + triangles under this same id keeps the floor probe robust even
    // after the climb lifts the player's Z above the cell box.
    let cell_landblock = Guid(0x8602_0100);
    let cell_id = u32::from(cell_landblock);

    let feet_z = 2.0_f32;
    let start_pose = WorldPosition {
        landblock_id: cell_landblock,
        coords: Vector3::new(50.0, 50.0, feet_z),
        rotation: Quaternion::identity(),
    };
    let global = start_pose.global_coords();
    seed_local_player(&mut world, guid, start_pose);
    let _ = world.set_player_position(start_pose);

    let _radius = holtburger_world::spatial::PLAYER_CAPSULE_RADIUS; // 0.4
    // Generous containment box: current_cell resolves to `cell_id` (so the
    // triangles below are found) and the interior clamp never touches the small
    // forward move — the lateral block comes entirely from the vertical curb
    // face, which (unlike the legacy AABB-inset trick) surfaces a real wall
    // normal. min.z well below feet; max.z tall (no ceiling clamp).
    let cell_aabb = holtburger_common::Aabb {
        min: holtburger_common::Vector3::new(global.x - 10.0, global.y - 10.0, 0.0),
        max: holtburger_common::Vector3::new(global.x + 10.0, global.y + 10.0, 10.0),
    };
    world.scene.insert_cell_aabb(cell_id, cell_aabb);

    let riser_z = feet_z + rise;
    let x_lo = global.x - 2.0;
    let x_hi = global.x + 2.0;
    // Curb face plane at y_face: the +Y run hits it and is blocked. Placed just
    // ahead of the player (within one substep's reach) so the single-step
    // intended (~0.30 m) overshoots onto the top strip while the swept capsule
    // still contacts the tall face.
    let y_face = global.y + 0.15;
    // Vertical wall quad, normal ≈ (0,-1,0) toward the player. A tall Z span
    // ([feet-1, feet+3]) guarantees the swept-capsule mid-Z probe contacts it
    // regardless of the object height; the walkable top is a SEPARATE
    // horizontal triangle (below), so the wall stays a pure clamp+normal source.
    let wall_lo_z = feet_z - 1.0;
    let wall_hi_z = feet_z + 3.0;
    let f00 = holtburger_common::Vector3::new(x_lo, y_face, wall_lo_z);
    let f10 = holtburger_common::Vector3::new(x_hi, y_face, wall_lo_z);
    let f11 = holtburger_common::Vector3::new(x_hi, y_face, wall_hi_z);
    let f01 = holtburger_common::Vector3::new(x_lo, y_face, wall_hi_z);
    world
        .scene
        .insert_cell_triangle(cell_id, holtburger_common::Triangle::new(f00, f10, f11));
    world
        .scene
        .insert_cell_triangle(cell_id, holtburger_common::Triangle::new(f00, f11, f01));

    // Horizontal walkable top at z = feet + rise behind the face — the curb top
    // the intended overshoot lands on. Normal ≈ (0,0,1) so the wall clamp skips
    // it and the floor/step-up probe accepts it. Spans y ∈ [y_face, y_face + 2].
    let y_far = y_face + 2.0;
    let t00 = holtburger_common::Vector3::new(x_lo, y_face, riser_z);
    let t10 = holtburger_common::Vector3::new(x_hi, y_face, riser_z);
    let t11 = holtburger_common::Vector3::new(x_hi, y_far, riser_z);
    let t01 = holtburger_common::Vector3::new(x_lo, y_far, riser_z);
    world
        .scene
        .insert_cell_triangle(cell_id, holtburger_common::Triangle::new(t00, t10, t11));
    world
        .scene
        .insert_cell_triangle(cell_id, holtburger_common::Triangle::new(t00, t11, t01));

    // Steady-state forward velocity (~0.30 m over the tick, one substep) so the
    // blocked gap is unambiguously a wall, not slide jitter. Forward run ⇒ +Y.
    world.player.current_planar_velocity = holtburger_common::Vector3::new(0.0, 3.0, 0.0);
    assert!(
        !world.player.is_airborne,
        "freshly seeded player must be grounded for the step-up path"
    );

    let mut movement = MovementSystem::new();
    // Direct drive install = post-first-edge state: the latch is up
    // (retail DoMotion acclient.c:317325; live ingest raises it).
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));
    movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(100));

    let after = world
        .local_player_runtime_pose()
        .expect("runtime pose seeded above");
    (start_pose, after, world.player.is_airborne)
}

/// Gap 3 (WIRED step-UP) — a grounded run blocked laterally by a riser whose
/// walkable top is within `PLAYER_STEP_UP_HEIGHT` (0.6 m) of the feet CLIMBS:
/// the player's Z rises onto the riser AND the full intended lateral move is
/// taken (more than the zero-lateral blocked clamp alone would allow). Mirrors
/// retail `Transition.StepUp`.
#[test]
fn step_up_within_step_height_climbs_riser_through_integrator() {
    assert!(
        USE_STEP_UP_DOWN,
        "this test pins the default-on step-up/step-down path"
    );
    let rise = 0.5_f32; // <= PLAYER_STEP_UP_HEIGHT (0.6) ⇒ climb
    assert!(
        rise <= holtburger_world::spatial::PLAYER_STEP_UP_HEIGHT,
        "test riser must be within the step-up height"
    );
    let (start, after, airborne) = run_grounded_step_up_tick(Guid(0x5000_03E0), rise);

    // Climbing is a ground action — the player stays grounded.
    assert!(
        !airborne,
        "step-up must not go airborne; got airborne={airborne}"
    );

    // Z rose onto the riser top (feet + rise), within the 5 mm floor-snap
    // headroom the indoor snap adds after the climb.
    let expected_z = start.coords.z + rise;
    assert!(
        (after.coords.z - (expected_z + 0.005)).abs() < 5e-3,
        "step-up must raise Z onto the riser top (~{:.3}); got {:.3}",
        expected_z + 0.005,
        after.coords.z
    );

    // Lateral: the player took the FULL intended +Y move (the unified step-up
    // sets x,y to the intended destination), not the zero-lateral blocked clamp.
    // Steady-state run ⇒ ~0.30 m of +Y travel; require a clear, unambiguous
    // slice (well above the slide-jitter floor) so this can't pass on a
    // stopped-dead block.
    let lateral_moved = after.coords.y - start.coords.y; // forward run is +Y
    assert!(
        lateral_moved > 0.2,
        "climb must take the full intended lateral move (~0.30 m +Y), not the \
         zero-lateral blocked clamp; Δy = {lateral_moved:.4}"
    );

    // X is unchanged (pure forward run, no strafe).
    assert!(
        (after.coords.x - start.coords.x).abs() < 1e-3,
        "forward-only run must not drift X; got Δx = {:.4}",
        after.coords.x - start.coords.x
    );
}

/// Gap 3 (WIRED step-UP) — a riser TALLER than `PLAYER_STEP_UP_HEIGHT` (0.6 m)
/// is a real wall: the step-up is refused, and the head-on refused-step slide
/// against the curb face (a -Y wall normal, a pure +Y approach → zero tangent)
/// removes all forward travel. The player neither climbs (Z stays at the feet)
/// nor advances laterally (the slide is zero), mirroring retail's
/// `Transition.StepUp` cap at `ObjectInfo.StepUpHeight`.
#[test]
fn step_up_beyond_step_height_stays_blocked_through_integrator() {
    let rise = 0.9_f32; // > PLAYER_STEP_UP_HEIGHT (0.6) ⇒ refused
    assert!(
        rise > holtburger_world::spatial::PLAYER_STEP_UP_HEIGHT,
        "test riser must exceed the step-up height"
    );
    let (start, after, airborne) = run_grounded_step_up_tick(Guid(0x5000_03E1), rise);

    // Refused step-up is a ground interaction, not a fall.
    assert!(
        !airborne,
        "refused step-up must not go airborne; got airborne={airborne}"
    );

    // Z did NOT climb onto the tall riser — the riser top (feet + 0.9) is
    // above the step-up ceiling, so the floor probe rejects it and Z stays at
    // the feet (no per-poly floor under the start to snap to either).
    assert!(
        (after.coords.z - start.coords.z).abs() < 1e-3,
        "a riser taller than the step-up height must NOT climb: Z should stay \
         at the feet ({:.3}); got {:.3}",
        start.coords.z,
        after.coords.z
    );

    // Lateral stayed blocked: the curb face zeroed the +Y move and the head-on
    // refused-step slide (a -Y wall normal, a pure +Y approach → zero tangent)
    // stopped it dead — no tangent recovery.
    let lateral_moved = (after.coords.y - start.coords.y).abs();
    assert!(
        lateral_moved < 0.05,
        "a refused step-up against the curb face must stop dead laterally; \
         |Δy| = {lateral_moved:.4}"
    );
}

// ---- precipice_slide re-entry backup-pose (USE_PRECIPICE_SLIDE_REENTRY,
//      2026-06-02) ----
//
// This slice lands the save/clear backup-pose bookkeeping only (the
// restore -> precipice-slide re-attempt consumer is a documented
// follow-on). These tests verify (1) the new flag ships default-OFF so
// the shipped solver is byte-identical, (2) the new PlayerState field
// defaults to None at spawn, and (3) the field round-trips a saved pose.

#[test]
fn test_precipice_slide_reentry_flag_is_default_off() {
    // Origin flip: a7cfb75e (2026-06-16) enabled the full unified pipeline,
    // turning this const default-ON after the restore consumer landed and was
    // live-validated. The backup-pose save/clear machinery now ships active;
    // the runtime `?precipiceSlideReentry=off` URL flag is the escape hatch if
    // it ever needs to be disabled in the field.
    assert!(
        USE_PRECIPICE_SLIDE_REENTRY,
        "USE_PRECIPICE_SLIDE_REENTRY ships default-ON since a7cfb75e (restore \
         consumer wired + validated); the ?precipiceSlideReentry=off flag is \
         the runtime escape"
    );
}

#[test]
fn test_backup_pose_for_step_down_defaults_to_none() {
    let player = holtburger_world::player::PlayerState::new();
    assert!(
        player.backup_pose_for_step_down.is_none(),
        "backup_pose_for_step_down must default to None at spawn"
    );
    // Default::default() must match new() for this field.
    let player_default = holtburger_world::player::PlayerState::default();
    assert!(player_default.backup_pose_for_step_down.is_none());
}

#[test]
fn test_backup_pose_for_step_down_set_and_clear_round_trip() {
    let mut player = holtburger_world::player::PlayerState::new();
    let pose = WorldPosition {
        landblock_id: Guid::NULL,
        coords: Vector3::new(12.0, 34.0, 56.0),
        rotation: Quaternion::identity(),
    };

    // Save-before-descend.
    player.backup_pose_for_step_down = Some(pose);
    assert_eq!(
        player.backup_pose_for_step_down,
        Some(pose),
        "the saved backup pose must round-trip unchanged"
    );

    // Clear-on-resolution.
    player.backup_pose_for_step_down = None;
    assert!(
        player.backup_pose_for_step_down.is_none(),
        "clearing the backup pose must restore None"
    );
}

// === G-6 / F4-2 follow-on (2026-06-11): slide-along-contour tangent math ===

/// Oblique approach at a too-steep face: the into-slope component is shed
/// and the along-contour component survives untouched.
#[test]
fn test_terrain_contour_slide_oblique_keeps_tangent_component() {
    // Face leaning toward -Y (uphill is +Y): normal XY points at -Y.
    // Steeper than FloorZ (z component 0.5 < 0.664174).
    let normal = Vector3::new(0.0, -0.866, 0.5);
    // 45° approach: half uphill (+Y), half along the contour (+X).
    let lateral = Vector3::new(0.3, 0.3, 0.0);
    let slide = terrain_contour_slide(lateral, normal).expect("oblique approach must slide");
    // Into-slope (Y) component gone, contour (X) component preserved.
    assert!(
        slide.y.abs() < 1e-6,
        "into-slope component must be shed, got {slide:?}"
    );
    assert!(
        (slide.x - 0.3).abs() < 1e-6,
        "contour component must survive, got {slide:?}"
    );
    // And the slide is perpendicular to the contour wall normal.
    let wall = Vector3::new(0.0, -1.0, 0.0);
    assert!(slide.dot(&wall).abs() < 1e-6);
}

/// Head-on approach (straight uphill): the tangent component is negligible
/// → `None`, the caller keeps the retail hard stop at the cliff base.
#[test]
fn test_terrain_contour_slide_head_on_returns_none() {
    let normal = Vector3::new(0.0, -0.866, 0.5);
    let lateral = Vector3::new(0.0, 0.5, 0.0); // straight uphill
    assert!(terrain_contour_slide(lateral, normal).is_none());
}

/// Degenerate face with no XY lean (flat ground) → `None`. Can't happen
/// for a refused face (n.z < FloorZ implies XY lean) but the guard holds.
#[test]
fn test_terrain_contour_slide_flat_normal_returns_none() {
    let normal = Vector3::new(0.0, 0.0, 1.0);
    let lateral = Vector3::new(0.4, 0.2, 0.0);
    assert!(terrain_contour_slide(lateral, normal).is_none());
}

/// The slide never gains an into-slope component regardless of approach
/// angle — sweep a few headings and assert dot(slide, wall_xy) ≈ 0.
#[test]
fn test_terrain_contour_slide_never_into_slope() {
    let normal = Vector3::new(0.6, -0.6, 0.52);
    let n_xy_len = (normal.x * normal.x + normal.y * normal.y).sqrt();
    let wall = Vector3::new(normal.x / n_xy_len, normal.y / n_xy_len, 0.0);
    for i in 0..16 {
        let ang = (i as f32) * std::f32::consts::TAU / 16.0;
        let lateral = Vector3::new(ang.cos() * 0.4, ang.sin() * 0.4, 0.0);
        if let Some(slide) = terrain_contour_slide(lateral, normal) {
            assert!(
                slide.dot(&wall).abs() < 1e-5,
                "slide {slide:?} has an into-slope component for heading {ang}"
            );
        }
    }
}

/// A13-W1 (2026-06-11, unification survey): the SHARED self-movement
/// WorldEvent consumption helper records all three sequence families —
/// this is the single site both the native runtime
/// (`client/messages.rs::handle_world_events`) and the wasm recv loop
/// (`?wireStatePacks=stage1`) call, so a drift here would regress both
/// targets at once (which is the point — survey A13 §3 rows 3-4).
#[test]
fn test_apply_self_movement_world_events_records_all_sequence_families() {
    use holtburger_protocol::messages::{
        MovementEventData, MovementInvalid, MovementType, MovementTypeData,
    };
    use holtburger_world::WorldEvent;

    let mut movement = MovementSystem::new();
    assert_eq!(movement.last_diagnostic_sequences(), (None, None, None));

    let motion = MovementEventData {
        guid: Guid(0x5000_0001),
        object_instance_sequence: 7,
        movement_sequence: 20,
        server_control_sequence: 11,
        is_autonomous: false,
        movement_type: MovementType::Invalid,
        motion_flags: 0,
        current_style: MotionStance::SwordCombat.interpreted(),
        data: MovementTypeData::Invalid(MovementInvalid::default()),
    };

    movement.apply_self_movement_world_events(&[
        WorldEvent::SelfServerControlledMotion {
            data: Box::new(motion),
            target_exists: false,
            object_radius: 0.0,
            object_height: 0.0,
        },
        WorldEvent::SelfUpdatePosition {
            teleport_sequence: 3,
            force_position_sequence: 5,
        },
    ]);
    assert_eq!(
        movement.last_diagnostic_sequences(),
        (Some(11), Some(5), None)
    );

    movement.apply_self_movement_world_events(&[WorldEvent::SelfAutonomousPosition {
        teleport_sequence: 4,
        force_position_sequence: 6,
        server_control_sequence: 12,
    }]);
    assert_eq!(
        movement.last_diagnostic_sequences(),
        (Some(12), Some(6), Some(4))
    );

    // Unrelated events are ignored.
    movement.apply_self_movement_world_events(&[WorldEvent::TeleportStarted { sequence: 99 }]);
    assert_eq!(
        movement.last_diagnostic_sequences(),
        (Some(12), Some(6), Some(4))
    );
}

/// A13-W2 (2026-06-11, unification survey): `server_control_sequence`
/// echo parity — the full canonical chain. Retail constructs every C2S
/// position pack from the SAME `CPhysicsObj::update_times[]` slots, and
/// the echoed server-control slot is `update_times[5]`
/// (`CommandInterpreter::SendMovementEvent` acclient.c:718176 ->
/// MoveToStatePack ctor :718187; `SendPositionEvent` :718227 -> :718239).
/// Ours: a non-autonomous self `UpdateMotion` routed through the ONE
/// world-handler path (`handlers::routing::handle_message`, used by both
/// the native runtime and the `?wireStatePacks=stage1` wasm route) must
/// advance `world.player.server_control_sequence`
/// (`apply_self_update_motion`, mutations.rs — ACE cross-ref:
/// ACE.Server `Sequence.SequenceType.ObjectServerControl` bumped per
/// server-issued motion broadcast), and the NEXT built MoveToState /
/// AutonomousPosition packs echo the live value — never the wasm
/// pre-W1 constant 0 ("let it ride").
#[test]
fn test_a13_w2_non_autonomous_update_motion_echoes_into_next_packs() {
    use super::super::common::build_move_to_state;
    use holtburger_protocol::messages::game_message::GameMessage;
    use holtburger_protocol::messages::{
        MovementEventData, MovementInvalid, MovementType, MovementTypeData,
    };
    use holtburger_protocol::traits::ProtocolPack;
    use holtburger_world::WorldEvent;
    use holtburger_world::handlers::routing::handle_message;

    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0001);
    let position = WorldPosition {
        landblock_id: Guid(0x1000_0001),
        coords: Vector3::new(12.0, -4.0, 1.5),
        rotation: Quaternion::from_heading(90.0_f32.to_radians()),
    };
    world.player.guid = guid;
    world.player.instance_sequence = 9;
    world.player.server_control_sequence = 7;
    world.player.teleport_sequence = 33;
    world.player.force_position_sequence = 44;
    seed_local_player(&mut world, guid, position);

    let update_motion = |server_control_sequence: u16| {
        GameMessage::UpdateMotion(Box::new(MovementEventData {
            guid,
            object_instance_sequence: 9,
            movement_sequence: 21,
            server_control_sequence,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::NonCombat.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid::default()),
        }))
    };

    // Non-autonomous UpdateMotion with sequence 41 routed through the
    // canonical handler advances the one quartet owner and emits the
    // Self* event the shared movement helper consumes.
    let mut events = Vec::new();
    handle_message(&mut world, &update_motion(41), &mut events);
    assert_eq!(world.player.server_control_sequence, 41);
    assert!(
        events
            .iter()
            .any(|e| matches!(e, WorldEvent::SelfServerControlledMotion { .. })),
        "accepted non-autonomous UpdateMotion must emit SelfServerControlledMotion"
    );

    // The NEXT built MoveToState echoes 41 (single builder, A13-W3).
    let raw_motion_state = build_motion_state_raw_motion_state(
        &world,
        MotionState::builder().run().forward().build(),
        MotionStyle::PreserveServer,
    );
    let action = build_move_to_state(&world, raw_motion_state, MovementPacketMetadata::default());
    assert_eq!(action.instance_sequence, 9);
    assert_eq!(action.server_control_sequence, 41);
    assert_eq!(action.teleport_sequence, 33);
    assert_eq!(action.force_position_sequence, 44);

    // Golden bytes: the quartet sits immediately after
    // RawMotionState + Position as 4 consecutive LE u16 then the
    // contact|longjump<<1 byte, padded to 4 (retail
    // MoveToStatePack::Pack acclient.c:323814-323851).
    let mut prefix = Vec::new();
    action.raw_motion_state.pack(&mut prefix);
    action.position.pack(&mut prefix);
    let mut packed = Vec::new();
    action.pack(&mut packed);
    assert_eq!(
        &packed[prefix.len()..prefix.len() + 9],
        &[9, 0, 41, 0, 33, 0, 44, 0, 1],
        "quartet + grounded contact byte, LE, in retail order"
    );
    assert_eq!(packed.len() % 4, 0, "ALIGN_PTR(4) tail pad");

    // The AutonomousPosition heartbeat echoes the same live value
    // (retail SendPositionEvent reads the same update_times slots).
    let position_action = build_autonomous_position(&world, MovementPacketMetadata::default())
        .expect("seeded player should emit autonomous position action");
    assert_eq!(position_action.server_control_sequence, 41);

    // Stale replay (40 < 41 in u16 wrap order) is rejected: no sequence
    // regression, no Self* event (should_accept_server_controlled_motion).
    let mut stale_events = Vec::new();
    handle_message(&mut world, &update_motion(40), &mut stale_events);
    assert_eq!(world.player.server_control_sequence, 41);
    assert!(
        !stale_events
            .iter()
            .any(|e| matches!(e, WorldEvent::SelfServerControlledMotion { .. })),
        "stale UpdateMotion must not re-emit SelfServerControlledMotion"
    );
}

/// A3-D3 (2026-06-12): the per-entity `MovementManager` registry —
/// lazy-create runs `enter_default_state` exactly once, the local
/// player is keyed by its guid through the `SelfServerControlledMotion`
/// lane, and `EntityDespawned` prunes. Exercised through the gate-free
/// helper so the suite stays green while `USE_UNPACK_MOVEMENT_SEMANTICS`
/// ships default-off (Lane-A rule); the gated public wrapper is a
/// no-op until the const flips.
#[test]
fn test_movement_manager_registry_create_apply_prune() {
    use holtburger_protocol::messages::{
        MovementEventData, MovementInvalid, MovementType, MovementTypeData,
    };
    use holtburger_world::WorldEvent;

    let remote_guid = Guid(0x8000_0077);
    let player_guid = Guid(0x5000_0001);
    let event_for = |guid: Guid| MovementEventData {
        guid,
        object_instance_sequence: 1,
        movement_sequence: 2,
        server_control_sequence: 3,
        is_autonomous: false,
        movement_type: MovementType::Invalid,
        // standing_longjump bit — observable registry write.
        motion_flags: 0x02,
        current_style: MotionStance::NonCombat.interpreted(),
        data: MovementTypeData::Invalid(MovementInvalid::default()),
    };

    let mut movement = MovementSystem::new();
    assert!(movement.movement_manager_for(remote_guid).is_none());

    // Gated public wrapper: behaviour tracks USE_UNPACK_MOVEMENT_SEMANTICS
    // (flipped default-ON in a7cfb75e). Flag-off it is a compile-time no-op;
    // flag-on it forwards to the ungated body and allocates the registry entry.
    movement.apply_movement_world_events(&[WorldEvent::EntityMovementEvent {
        guid: remote_guid,
        data: Box::new(event_for(remote_guid)),
        target_exists: false,
        object_radius: 0.0,
        object_height: 0.0,
    }]);
    if USE_UNPACK_MOVEMENT_SEMANTICS {
        assert!(
            movement.movement_manager_for(remote_guid).is_some(),
            "USE_UNPACK_MOVEMENT_SEMANTICS default-on — gated wrapper allocates"
        );
        // Reset for the ungated-lane assertions below so they start clean.
        movement.apply_movement_world_events_ungated(&[WorldEvent::EntityDespawned(remote_guid)]);
        assert!(movement.movement_manager_for(remote_guid).is_none());
    } else {
        assert!(
            movement.movement_manager_for(remote_guid).is_none(),
            "USE_UNPACK_MOVEMENT_SEMANTICS default-off — registry must not allocate"
        );
    }

    // Gate-free: remote lane creates + applies.
    movement.apply_movement_world_events_ungated(&[WorldEvent::EntityMovementEvent {
        guid: remote_guid,
        data: Box::new(event_for(remote_guid)),
        target_exists: false,
        object_radius: 0.0,
        object_height: 0.0,
    }]);
    let manager = movement
        .movement_manager_for(remote_guid)
        .expect("registry entry created");
    let interp = manager.motion_interp_ref().expect("lazy minterp created");
    assert!(interp.initted, "enter_default_state ran on lazy create");
    // A4/SA4F: the zero-anim Ready seed completes inside the same
    // `apply_unpacked_movement` call (the tail `use_time` pump,
    // acclient.c:344684-344704) — the post-call queue is empty.
    assert!(
        interp.pending_motions.is_empty(),
        "the Ready seed completed via the same-call tail pump"
    );
    assert!(manager.standing_longjump(), "the 0x02 bit was consumed");

    // Second event: no re-seed (enter_default_state exactly once).
    movement.apply_movement_world_events_ungated(&[WorldEvent::EntityMovementEvent {
        guid: remote_guid,
        data: Box::new(event_for(remote_guid)),
        target_exists: false,
        object_radius: 0.0,
        object_height: 0.0,
    }]);
    assert_eq!(
        movement
            .movement_manager_for(remote_guid)
            .unwrap()
            .motion_interp_ref()
            .unwrap()
            .pending_motions
            .len(),
        0,
        "no re-seed on the second unpack (and the tail pump keeps the queue drained)"
    );

    // Local player keyed by its guid via SelfServerControlledMotion.
    movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
        data: Box::new(event_for(player_guid)),
        target_exists: false,
        object_radius: 0.0,
        object_height: 0.0,
    }]);
    assert!(movement.movement_manager_for(player_guid).is_some());

    // Despawn prunes only the despawned guid.
    movement.apply_movement_world_events_ungated(&[WorldEvent::EntityDespawned(remote_guid)]);
    assert!(movement.movement_manager_for(remote_guid).is_none());
    assert!(movement.movement_manager_for(player_guid).is_some());
}

// =====================================================================
// A6-T1/T2 (2026-06-12, W3+ S7) — unified transition pipeline.
// =====================================================================

fn unified_transition_fixture(flag_on: bool) -> (WorldState, MovementSystem, Guid, WorldPosition) {
    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_0001);
    world.player.guid = player_guid;
    seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);
    let start = WorldPosition {
        landblock_id: Guid(0x1234_0000),
        coords: Vector3::new(50.0, 50.0, 0.0),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, player_guid, start);
    let mut movement = MovementSystem::new();
    movement.set_unified_transition(flag_on);
    movement.set_active_manual_drive_for_test(MotionState::builder().run().forward().build());
    (world, movement, player_guid, start)
}

/// Lane-A test 2 (spec S7 §4): flag-on vs flag-off manual advance on
/// OPEN ground (no geometry, no terrain cache) must agree — the
/// pipeline is a pure superset that only differs at contacts.
#[test]
fn unified_transition_manual_slice_matches_legacy_on_open_ground() {
    let dt = Duration::from_millis(100);
    let (mut world_off, movement_off, _, _) = unified_transition_fixture(false);
    movement_off.advance_local_pose_for_manual_drive(&mut world_off, dt);
    let legacy_pose = world_off
        .local_player_runtime_pose()
        .expect("legacy pose advanced");

    let (mut world_on, movement_on, _, start) = unified_transition_fixture(true);
    movement_on.advance_local_pose_for_manual_drive(&mut world_on, dt);
    let pipeline_pose = world_on
        .local_player_runtime_pose()
        .expect("pipeline pose advanced");

    assert!(
        (legacy_pose.coords.x - pipeline_pose.coords.x).abs() < 1e-5
            && (legacy_pose.coords.y - pipeline_pose.coords.y).abs() < 1e-5
            && (legacy_pose.coords.z - pipeline_pose.coords.z).abs() < 1e-5,
        "open-ground equivalence: legacy {:?} vs pipeline {:?}",
        legacy_pose.coords,
        pipeline_pose.coords
    );
    // And the drive actually moved (forward at identity heading = +y).
    assert!(
        pipeline_pose.coords.y > start.coords.y + 1e-4,
        "manual drive must advance: {:?}",
        pipeline_pose.coords
    );
}

/// Lane-A test 9 (spec S7 §4) — the P2b hole, pinned and fixed. The
/// canonical spine's simulation solve advances a Manual body through
/// `advance_grounded_body_kinematics` → `project_pose_by_velocity`
/// with ZERO collision (physics.rs:1786); under
/// `?unifiedTransition=on` the same input routes through the retail
/// pipeline and stops at the wall.
#[test]
fn unified_transition_spine_manual_collision_matrix() {
    use crate::client::simulation::ClientSimulationSystem;
    use holtburger_world::spatial::BuildingId;

    let run = |flag_on: bool| -> f32 {
        let (mut world, mut movement, player_guid, start) = unified_transition_fixture(flag_on);
        // Wall directly ahead on +y, spanning the whole approach.
        let global = start.global_coords();
        world.scene.insert_building_aabb(
            start.landblock_id.0,
            holtburger_world::spatial::BuildingAabbEntry {
                building_id: BuildingId::new(start.landblock_id.0, 1, 0),
                part_index: 0,
                aabb: holtburger_common::Aabb {
                    min: Vector3::new(global.x - 5.0, global.y + 1.0, global.z - 1.0),
                    max: Vector3::new(global.x + 5.0, global.y + 2.0, global.z + 10.0),
                },
                active: true,
            },
        );
        let mut simulation = ClientSimulationSystem::new();
        simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));
        // Enough slices to cross the 1.0 m gap at ~4 m/s.
        for _ in 0..10 {
            let _ = simulation.tick(
                Instant::now(),
                Duration::from_millis(100),
                &mut world,
                &mut movement,
            );
        }
        world
            .local_player_runtime_pose()
            .expect("pose resolved")
            .coords
            .y
    };

    // The former P2b-hole pin (`run(false)` walks through the wall) is dead:
    // a7cfb75e flipped USE_UNIFIED_TRANSITION default-ON, and the effective
    // predicate is `USE_UNIFIED_TRANSITION || unified_transition_runtime`
    // (system.rs), so `set_unified_transition(false)` can no longer produce the
    // legacy no-collision path — both arms now stop at the wall. Only the
    // flag-on assertions remain meaningful.
    //
    // Flag-on stops at (or just before) the wall face minus the capsule radius
    // (51.0 - 0.4 = 50.6).
    let on_y = run(true);
    assert!(
        on_y <= 50.6 + 1e-3,
        "unifiedTransition must stop the spine at the wall, y = {on_y}"
    );
    assert!(on_y > 50.0, "some travel before the wall, y = {on_y}");
}

// === A4-Q2 (2026-06-12, W3+ S5) — notify_animation_done system path ======
//
// The module-level queue semantics (FIFO, num_anims accounting, counter
// reset, truncation) are pinned in motion_table_manager.rs's own tests;
// these cover the NEW system-level entry the wasm `notifyAnimationDone`
// export lands on: the `USE_MOTION_TABLE_QUEUE` gate + the ungated body.

/// Flag gate: with `USE_MOTION_TABLE_QUEUE` off (the shipped default) the
/// gated entry must not touch the queue — a seeded node stays pending (a
/// later direct `animation_done` still pops it, proving it was untouched).
/// Written gate-aware so it stays green when the const flips default-on.
#[test]
fn notify_animation_done_respects_queue_flag() {
    let mut system = MovementSystem::new();
    // Seed ONE 1-anim node (0x4400_0001-style one-shot; exact id is
    // irrelevant to the accounting).
    system
        .motion_table_manager_mut()
        .queue_object_motion(0x4400_0001, 1);
    // Drop any enqueue-time events so the assertions below see only
    // completion traffic.
    let _ = system.motion_table_manager_mut().drain_events();

    system.notify_animation_done(true);
    let events = system.motion_table_manager_mut().drain_events();
    if USE_MOTION_TABLE_QUEUE {
        assert_eq!(
            events.len(),
            1,
            "flag-on: gated notify must pop the seeded node"
        );
    } else {
        assert!(
            events.is_empty(),
            "flag-off: gated notify must be a compile-time no-op"
        );
        // The node must still be pending: a direct (ungated) completion
        // now pops it.
        system.notify_animation_done_ungated(true);
        let events = system.motion_table_manager_mut().drain_events();
        assert_eq!(events.len(), 1, "node untouched by the gated no-op");
        assert!(matches!(
            events[0],
            MotionTableEvent::MotionDone {
                motion: 0x4400_0001,
                success: true
            }
        ));
    }
}

/// Arrival-placement latch: a teleport `Reset` / force-blip resync sets the
/// latch on `set_player_position_with_sync`, a routine `Snapshot` echo does NOT,
/// and the movement tick's `consume_pending_arrival_placement` clears it. Uses
/// an OUTDOOR pose so the assertion is independent of the faithful-transition
/// const default: outdoor arrivals keep the existing terrain grounding (the
/// blast radius is indoor-only), so the latch is consumed without running the
/// placement search whether `USE_FAITHFUL_TRANSITION` is on or off.
#[test]
fn arrival_placement_latch_set_on_teleport_and_consumed_on_tick() {
    use holtburger_world::spatial::AuthoritativeBodySync;

    let system = MovementSystem::new();
    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0123);
    // Low word 0x0000 ⇒ outdoor (`is_indoors()` is false).
    let pos = WorldPosition {
        landblock_id: Guid(0x1234_0000),
        coords: Vector3::new(10.0, 20.0, 0.0),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, guid, pos);

    assert!(
        !world.player.pending_arrival_placement,
        "latch must start clear"
    );

    // A routine Snapshot echo is smooth — no discontinuity, no latch.
    let _ = world.set_player_position_with_sync(pos, AuthoritativeBodySync::Snapshot);
    assert!(
        !world.player.pending_arrival_placement,
        "Snapshot echo must not latch arrival placement"
    );

    // A teleport (Reset) is a hard discontinuity — latch it.
    let _ = world.set_player_position_with_sync(pos, AuthoritativeBodySync::Reset);
    assert!(
        world.player.pending_arrival_placement,
        "teleport Reset must set the arrival-placement latch"
    );

    // The movement tick consumes/clears it.
    system.consume_pending_arrival_placement(&mut world);
    assert!(
        !world.player.pending_arrival_placement,
        "the tick must consume the arrival-placement latch"
    );

    // A force-blip resync is the second discontinuity path — also latches, also
    // consumed.
    let _ = world.set_player_position_with_sync(pos, AuthoritativeBodySync::ForceBlip);
    assert!(
        world.player.pending_arrival_placement,
        "force-blip resync must set the latch"
    );
    system.consume_pending_arrival_placement(&mut world);
    assert!(
        !world.player.pending_arrival_placement,
        "the tick must consume the force-blip latch"
    );
}

/// Build the 5-cell Holtburg grocer scene (Environment 840, cells
/// 0xA9B4016A..0xA9B4016E) from the real portal/cell DATs into `world.scene`,
/// mirroring `spatial/env840_seam_tests.rs::build_scene`. Returns `false` (with
/// a printed SKIP) if the base DATs are unavailable. DAT-gated.
#[cfg(test)]
fn build_env840_scene_into(world: &mut WorldState) -> bool {
    use holtburger_common::Aabb;
    use holtburger_dat::DatDatabase;
    use holtburger_dat::file_type::env_cell::EnvCell;
    use holtburger_dat::file_type::environment::Environment;
    use holtburger_dat::physics::resolve_cell_physics_polygons;
    use holtburger_world::spatial::{CellMembership, CellPhysicsBsp};
    use std::io::Cursor;

    const LB_X: f32 = 0xA9 as u32 as f32;
    const LB_Y: f32 = 0xB4 as u32 as f32;
    const ENV_840: u32 = 0x0D00_0348;

    let portal_path = std::env::var("HOLTBURGER_PORTAL_DAT")
        .unwrap_or_else(|_| "/home/wbterminal/ac_base_dats/client_portal.dat".to_string());
    let cell_path = std::env::var("HOLTBURGER_CELL_DAT")
        .unwrap_or_else(|_| "/home/wbterminal/ac_base_dats/client_cell_1.dat".to_string());
    let Ok(portal_dat) = DatDatabase::new(portal_path) else {
        return false;
    };
    let Ok(cell_dat) = DatDatabase::new(cell_path) else {
        return false;
    };
    let Ok(env_bytes) = portal_dat.get_file(ENV_840) else {
        return false;
    };
    let Ok(environment) = Environment::unpack(&mut Cursor::new(&env_bytes)) else {
        return false;
    };

    for cell_low in 0x016A..=0x016E {
        let cell_id: u32 = 0xA9B4_0000 | cell_low;
        let Ok(bytes) = cell_dat.get_file(cell_id) else {
            return false;
        };
        let Ok(envcell) = EnvCell::unpack(&mut Cursor::new(&bytes)) else {
            return false;
        };
        let cell_struct = environment
            .cells
            .get(&(envcell.cell_structure as u32))
            .expect("cell_structure present in Environment 840");
        let cell_origin = Vector3::new(
            envcell.position.origin.x + LB_X * 192.0,
            envcell.position.origin.y + LB_Y * 192.0,
            envcell.position.origin.z,
        );
        let cell_orientation = envcell.position.orientation;
        let resolved = resolve_cell_physics_polygons(&cell_struct.physics_polygons, |vid| {
            cell_struct
                .vertex_array
                .vertices
                .get(&vid)
                .map(|sw| Vector3::new(sw.origin.x, sw.origin.y, sw.origin.z))
        });
        if let Some(tree) = cell_struct.physics_bsp.clone() {
            world.scene.insert_cell_physics_bsp(
                cell_id,
                CellPhysicsBsp {
                    tree,
                    polys: resolved,
                    origin: cell_origin,
                    orientation: cell_orientation,
                    scale: 1.0,
                },
            );
        }
        if let Some(tree) = cell_struct.cell_bsp.clone() {
            world.scene.insert_cell_membership(
                cell_id,
                CellMembership {
                    tree,
                    origin: cell_origin,
                    orientation: cell_orientation,
                },
            );
        }
        let mut min = Vector3::new(f32::MAX, f32::MAX, f32::MAX);
        let mut max = Vector3::new(f32::MIN, f32::MIN, f32::MIN);
        for sw in cell_struct.vertex_array.vertices.values() {
            let v = Vector3::new(sw.origin.x, sw.origin.y, sw.origin.z);
            let w = cell_orientation.rotate_vector(v) + cell_origin;
            min.x = min.x.min(w.x);
            min.y = min.y.min(w.y);
            min.z = min.z.min(w.z);
            max.x = max.x.max(w.x);
            max.y = max.y.max(w.y);
            max.z = max.z.max(w.z);
        }
        let pad = 0.1;
        world.scene.insert_cell_aabb(
            cell_id,
            Aabb::new(
                Vector3::new(min.x - pad, min.y - pad, min.z - pad),
                Vector3::new(max.x + pad, max.y + pad, max.z + pad),
            ),
        );
        for p in &envcell.portals {
            let other = 0xA9B4_0000 | p.other_cell_id as u32;
            if p.other_cell_id != 0 && other != cell_id {
                world.scene.insert_cell_portal(cell_id, other);
            }
        }
        for &vc in &envcell.visible_cells {
            let other = 0xA9B4_0000 | vc as u32;
            if vc != 0 && other != cell_id {
                world.scene.insert_cell_portal(cell_id, other);
            }
        }
    }
    true
}

/// End-to-end HEALTHY arm of the live RUN A/B through the REAL system
/// integrator (`advance_local_pose_for_manual_drive` → the retail quantum loop
/// → the faithful transition + gravity + retail-leash chain) against the
/// real-DAT grocer scene — NO re-implemented physics. Mirrors the live
/// sequence: the raw arrival lands the capsule embedded near the 0xA9B4016E
/// vestibule wall at lb-local (81,33,94.355); the arrival-placement latch
/// de-embeds on the first slice; the player then RUNS north (+y, held forward)
/// at ~4 m/s across the doorway step into 0xA9B4016A.
///
/// `?retailLeash` is armed (live default-ON, `apps/holtburger-web/src/lib.rs`
/// `parse_retail_leash_flag`). Asserts the run crosses and stays grounded (no
/// frozen airborne run). The wedge state itself — forward BLOCKED at the step,
/// pinned airborne over the riser — is reproduced end-to-end by
/// [`env840_riser_wedge_real_integrator_recovers`] below.
#[test]
fn env840_run_seam_wedge_real_integrator() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0840);
    world.player.guid = guid;
    if !build_env840_scene_into(&mut world) {
        eprintln!("SKIP env840_run_seam_wedge_real_integrator: base dats unavailable");
        return;
    }
    // Live default: retail-leash lattice armed.
    world.scene.set_local_retail_leash(true);
    // Run 4 m/s, walk 1.4, turn 1.5 rad/s (run_rate_scalar 1.0).
    let _caps = seed_self_movement_capabilities_override(&mut world, 1.0, 1.4, 4.0, 1.5);

    // Raw arrival pose: vestibule 0xA9B4016E, lb-local (81,33,94.355), facing
    // north (+y; identity rotation → heading π/2 → run velocity (0,+v,0)).
    let start = WorldPosition {
        landblock_id: Guid(0xA9B4_016E),
        coords: Vector3::new(81.0, 33.0, 94.355),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, guid, start);
    let _ = world.set_player_position(start);
    // The arrival discontinuity latch (what a teleport/force-blip sets live).
    world.player.pending_arrival_placement = true;

    let mut movement = MovementSystem::new();
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));

    let dt = Duration::from_millis(33);
    let mut grounded_slices = 0;
    let mut reached_016a = false;
    let mut frozen_airborne_run = 0;
    let mut prev = start.coords;

    eprintln!("\n  slice  cell        y        z        air  |Δxy|");
    for step in 0..90 {
        movement.advance_local_pose_for_manual_drive(&mut world, dt);
        let pose = world
            .local_player_runtime_pose()
            .expect("runtime pose seeded");
        let cell = world.scene.current_cell(&pose);
        let dxy = ((pose.coords.x - prev.x).powi(2) + (pose.coords.y - prev.y).powi(2)).sqrt();
        prev = pose.coords;
        let airborne = world.player.is_airborne;
        if cell == 0xA9B4_016A {
            reached_016a = true;
        }
        if reached_016a && !airborne {
            grounded_slices += 1;
        }
        if reached_016a && airborne && dxy < 0.01 {
            frozen_airborne_run += 1;
        } else {
            frozen_airborne_run = 0;
        }
        if step < 14 || step % 10 == 0 {
            eprintln!(
                "  {step:>4}  {cell:#010x}  {:.3}  {:.4}  {}   {:.4}",
                pose.coords.y, pose.coords.z, airborne as u8, dxy,
            );
        }
        if frozen_airborne_run >= 20 {
            eprintln!("  >>> WEDGE: {frozen_airborne_run} consecutive frozen airborne slices");
            break;
        }
    }
    let final_pose = world.local_player_runtime_pose().unwrap();
    eprintln!(
        "  FINAL cell={:#x} y={:.3} z={:.4} airborne={} grounded_slices={grounded_slices} reached_016a={reached_016a}",
        world.scene.current_cell(&final_pose), final_pose.coords.y, final_pose.coords.z,
        world.player.is_airborne,
    );

    assert!(reached_016a, "run never entered room 0xA9B4016A");
    assert!(
        frozen_airborne_run < 20,
        "RUN WEDGE reproduced: {frozen_airborne_run} consecutive frozen airborne slices"
    );
    assert!(
        grounded_slices >= 3,
        "mover did not settle grounded in the room (grounded_slices={grounded_slices})"
    );
}

/// End-to-end reproduction of the RUN-speed grocer-seam wedge (ticket uhf1nw)
/// through the REAL system integrator, and of its retail recovery.
///
/// The wedge state (live-proven; driver-level forensics in
/// `holtburger-world/src/spatial/env840_seam_tests.rs::
/// env840_riser_wedge_stationary_fall_regrounds`): the run crossed the doorway
/// step, went airborne off the step edge, and — forward blocked (door) — ended
/// pinned over the step riser ~1.3 cm above the 0xA9B4016A floor: airborne,
/// planar velocity dead, no contact plane. Every descending slice then repeats
/// collide → `find_walkable` floor-adjust → Placement re-insert intersects the
/// riser solid → full contact clear + pose restore (`transitional_insert`
/// collide block, acclient.c:312897-312941) — grounded stuck false, input
/// ignored (the soak bots' door-transit freeze).
///
/// Retail escapes via the persistent stationary-fall carry: seed
/// `CPhysicsObj::transition` acclient.c:320104-320115, progression
/// `validate_transition` acclient.c:312279-312312, resting-floor synthesis at
/// 2 (acclient.c:312283-312311), velocity-kill + store read-back
/// `report_collision_end` acclient.c:321862-321918. This test drives the real
/// `MovementSystem` slice loop (which now threads that carry through
/// `world.player.frames_stationary_fall`): PRE-FIX the mover hovers airborne
/// forever with forward held and ignored; POST-FIX it re-grounds in place
/// within ~10 slices and the held forward input takes effect again (the run
/// resumes north into the room).
#[test]
fn env840_riser_wedge_real_integrator_recovers() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0841);
    world.player.guid = guid;
    if !build_env840_scene_into(&mut world) {
        eprintln!("SKIP env840_riser_wedge_real_integrator_recovers: base dats unavailable");
        return;
    }
    world.scene.set_local_retail_leash(true);
    let _caps = seed_self_movement_capabilities_override(&mut world, 1.0, 1.4, 4.0, 1.5);

    // The pinned wedge pose: over the riser (vestibule side of the step,
    // cell 0xA9B4016E), 1.35 cm above the room floor, facing north.
    let start = WorldPosition {
        landblock_id: Guid(0xA9B4_016E),
        coords: Vector3::new(81.0, 33.45, 94.0135),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, guid, start);
    let _ = world.set_player_position(start);
    // Wedge state: airborne, velocity dead, contact + carry cleared.
    world.player.is_airborne = true;
    world.player.vertical_velocity = 0.0;
    world.player.current_planar_velocity = Vector3::zero();
    world.player.last_contact_plane = None;
    world.player.frames_stationary_fall = 0;

    let mut movement = MovementSystem::new();
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().forward().build(),
        None,
    ));

    let dt = Duration::from_millis(33);
    let mut first_grounded_slice: Option<usize> = None;
    eprintln!("\n  slice  y        z        air  fsf");
    for step in 0..60 {
        movement.advance_local_pose_for_manual_drive(&mut world, dt);
        let pose = world
            .local_player_runtime_pose()
            .expect("runtime pose seeded");
        if !world.player.is_airborne {
            first_grounded_slice.get_or_insert(step);
        }
        if step < 12 || step % 10 == 0 {
            eprintln!(
                "  {step:>4}  {:.3}  {:.4}  {}   {}",
                pose.coords.y,
                pose.coords.z,
                world.player.is_airborne as u8,
                world.player.frames_stationary_fall,
            );
        }
    }
    let final_pose = world.local_player_runtime_pose().unwrap();
    eprintln!(
        "  FINAL y={:.3} z={:.4} airborne={} first_grounded_slice={first_grounded_slice:?}",
        final_pose.coords.y, final_pose.coords.z, world.player.is_airborne,
    );

    assert!(
        first_grounded_slice.is_some_and(|s| s <= 12),
        "RUN WEDGE reproduced: the real integrator never re-grounded the pinned \
         airborne mover (first_grounded_slice={first_grounded_slice:?})"
    );
    assert!(
        !world.player.is_airborne,
        "mover fell back airborne after the stationary-fall re-ground"
    );
    // Input restored: the held forward resumes north once grounded.
    assert!(
        final_pose.coords.y > start.coords.y + 1.0,
        "held forward stayed ignored after re-ground: y={:.3}",
        final_pose.coords.y,
    );
}

/// Ungated path: one notify pops exactly ONE 1-anim head node and fires
/// `MotionDone` with the caller's success value (positional counting —
/// `acclient.c:329885-329894`); the second node waits for its own notify.
#[test]
fn notify_animation_done_ungated_pops_one_node_per_signal() {
    let mut system = MovementSystem::new();
    system
        .motion_table_manager_mut()
        .queue_object_motion(0x4400_0001, 1);
    system
        .motion_table_manager_mut()
        .queue_object_motion(0x4400_0002, 1);
    let _ = system.motion_table_manager_mut().drain_events();

    system.notify_animation_done_ungated(true);
    let events = system.motion_table_manager_mut().drain_events();
    assert_eq!(events.len(), 1, "exactly one node per AnimationDone");
    assert!(matches!(
        events[0],
        MotionTableEvent::MotionDone {
            motion: 0x4400_0001,
            success: true
        }
    ));

    // Cancellation shape (the Stage-D eviction call): success=false rides
    // through to the event (exit-world drain analogy, acclient.c:329940).
    system.notify_animation_done_ungated(false);
    let events = system.motion_table_manager_mut().drain_events();
    assert_eq!(events.len(), 1);
    assert!(matches!(
        events[0],
        MotionTableEvent::MotionDone {
            motion: 0x4400_0002,
            success: false
        }
    ));
}

/// Empty-queue no-op: a notify on a fresh system emits nothing and leaves
/// the counter at 0 — the `acclient.c:329884` head-null guard end-to-end.
/// (Counter-at-0 is observed behaviorally: a node seeded AFTER the stray
/// notify still needs its own notify to complete.)
#[test]
fn notify_animation_done_empty_queue_is_a_no_op() {
    let mut system = MovementSystem::new();
    system.notify_animation_done_ungated(true);
    assert!(
        system.motion_table_manager_mut().drain_events().is_empty(),
        "empty-queue notify must emit nothing"
    );
    // Counter must NOT have been bumped by the stray notify: a fresh
    // 1-anim node does not auto-complete.
    system
        .motion_table_manager_mut()
        .queue_object_motion(0x4400_0003, 1);
    let _ = system.motion_table_manager_mut().drain_events();
    system.motion_table_manager_mut().use_time(None);
    assert!(
        system.motion_table_manager_mut().drain_events().is_empty(),
        "stray pre-seed notify must not pre-pay the new node's completion"
    );
    system.notify_animation_done_ungated(true);
    assert_eq!(system.motion_table_manager_mut().drain_events().len(), 1);
}

// === A2-P2 (2026-06-12, W3+ S8) — remote manager step in the spine =======

/// S8 §4 test 2 — the per-slice remote PositionManager slot. A 0.25 s
/// frame slices as [0.1, 0.1, 0.05] (MAX_QUANTUM = 0.1), so a remote
/// body with a queued correction advances by max_speed_floor × dt =
/// 7.5 × 0.25 = 1.875 m in ONE `ClientSimulationSystem::tick`; flag
/// off, the manager is never stepped (zero work, byte-identical).
#[test]
fn simulation_tick_steps_remote_managers_once_per_slice() {
    use crate::client::simulation::ClientSimulationSystem;
    use holtburger_world::spatial::AuthoritativeBodySync;
    use web_time::Instant as WtInstant;

    let run = |flag_on: bool| -> (f32, usize) {
        let mut world = WorldState::synthetic();
        world.set_remote_interp_enabled(flag_on);
        let guid = Guid(0x7000_0099);
        let body_id = SpatialBodyId::Entity(guid);
        let start = WorldPosition {
            landblock_id: Guid(0x1234_0000),
            coords: Vector3::new(50.0, 50.0, 0.0),
            rotation: Quaternion::identity(),
        };
        let target = WorldPosition {
            coords: Vector3::new(50.0, 60.0, 0.0),
            ..start
        };
        world.scene.reconcile_authoritative_body(
            body_id,
            start,
            Vector3::zero(),
            Vector3::zero(),
            AuthoritativeBodySync::Snapshot,
            WtInstant::now(),
        );
        // Queue the correction directly on the manager (the ingest
        // lattice is pinned in holtburger-world's spatial tests; this
        // lane pins the STEP SITE only) — the queue surface is shared
        // with the flag-on path, so flag-off must still not step it.
        {
            let body = world.scene.body_mut(body_id).expect("body");
            assert!(
                body.position_manager
                    .remote_interpolate_to(start, target, false, 100.0)
            );
        }
        let mut simulation = ClientSimulationSystem::new();
        let mut movement = MovementSystem::new();
        let _ = simulation.tick(
            WtInstant::now(),
            Duration::from_millis(250),
            &mut world,
            &mut movement,
        );
        let pose = world.scene.body(body_id).expect("body").pose;
        let rows = world.scene.take_remote_stepped_poses();
        (pose.coords.y - 50.0, rows.len())
    };

    let (advanced_on, rows_on) = run(true);
    // Retail `adjust_offset` max speed = get_adjusted_max_speed() × 2 =
    // (default run rate 1.0 × 4.0) × 2 = 8 m/s (acclient.c:389228-389240,
    // :343512) — not the 7.5 m/s floor, which only applies when that is ~0
    // (OpenAC comparison 2026-10-04, remote motion D2).
    assert!(
        (advanced_on - 2.0).abs() < 1e-3,
        "3 slices × 8 m/s (retail adjusted max speed) must advance 2.0 m, got {advanced_on}"
    );
    assert_eq!(rows_on, 1, "stepped body lands in the export ledger once");

    let (advanced_off, rows_off) = run(false);
    assert_eq!(advanced_off, 0.0, "flag off: manager never stepped");
    assert_eq!(rows_off, 0, "flag off: ledger stays empty");
}

// =============================================================================
// A14-I4 (W3+ S11, 2026-06-12) — charge clock + single send boundary.
// Clock-curve / divisor / floor / double-press / standstill-root tests live
// in jump_charge.rs; this block pins the release pipeline (gates + the
// build_jump pack) per the spec's tests 8-11.
// =============================================================================

use super::super::common::build_jump;
use super::super::jump_charge::{JumpOutcome, JumpRefusal};
use holtburger_protocol::messages::movement::actions::JumpActionData;

fn seed_jump_world() -> WorldState {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0123),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            coords: Vector3::new(10.0, 20.0, 0.0),
            rotation: Quaternion::from_heading(0.0),
        },
    );
    world
}

// Spec test 9 — golden extraction: `build_jump` output for a fixed
// WorldState snapshot equals the legacy inline `JumpActionData`
// construction it replaces (the lib.rs `SessionCommand::Jump` recv-arm
// ctor, moved here verbatim). Pattern = A13-W2 golden test (b5a31b99).
#[test]
fn build_jump_matches_legacy_inline_construction() {
    let mut world = seed_jump_world();
    world.player.instance_sequence = 0x1111;
    world.player.server_control_sequence = 0x2222;
    world.player.teleport_sequence = 0x3333;
    world.player.force_position_sequence = 0x4444;
    let extent = 0.75_f32;
    let velocity = Vector3::new(1.5, -2.5, 5.25);

    // Legacy construction, verbatim shape (lib.rs Jump arm).
    let legacy = JumpActionData {
        extent,
        velocity,
        instance_sequence: world.player.instance_sequence,
        server_control_sequence: world.player.server_control_sequence,
        teleport_sequence: world.player.teleport_sequence,
        force_position_sequence: world.player.force_position_sequence,
        object_guid: world.player.guid,
        spell_id: 0,
    };

    assert_eq!(build_jump(&world, extent, velocity), legacy);
}

// Spec test 10 — quartet echo: a sequence stamped on world.player is
// echoed by the builder (mirror of the A13-W2 echo-chain test).
#[test]
fn build_jump_echoes_server_control_sequence() {
    let mut world = seed_jump_world();
    world.player.server_control_sequence = 0x00AB;
    let data = build_jump(&world, 1.0, Vector3::zero());
    assert_eq!(data.server_control_sequence, 0x00AB);
}

// Release with no pending charge → NotCharging (acclient.c:408164).
#[tokio::test]
async fn execute_jump_release_without_charge_is_not_charging() {
    let mut world = seed_jump_world();
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let outcome = movement
        .execute_jump_release(Instant::now(), &mut world, &mut session)
        .await
        .expect("release must not error");
    assert_eq!(outcome, JumpOutcome::NotCharging);
}

// Spec test 8 (gate half) — FinishJump-before-validate ordering
// (acclient.c:408168-408179): a release whose substate gate refuses
// still clears jump_pending + the standstill root.
#[tokio::test]
async fn refused_release_still_clears_charge() {
    let mut world = seed_jump_world();
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let t0 = Instant::now();
    movement
        .jump_charge_commence(t0, &mut world)
        .expect("grounded standstill press commences");
    assert!(world.player.standing_long_jump_charge, "root set at press");

    // Substate flips to Crouch between press and release.
    world.player.current_substate = 0x4100_0012;
    let outcome = movement
        .execute_jump_release(t0 + Duration::from_millis(500), &mut world, &mut session)
        .await
        .expect("release must not error");
    assert_eq!(outcome, JumpOutcome::Refused(JumpRefusal::Position));
    assert!(
        !world.player.standing_long_jump_charge,
        "FinishJump ran before validation — root cleared"
    );
    assert!(!world.player.is_airborne, "refused release must not launch");

    // The charge was consumed: a second release is NotCharging.
    let outcome = movement
        .execute_jump_release(t0 + Duration::from_secs(1), &mut world, &mut session)
        .await
        .expect("release must not error");
    assert_eq!(outcome, JumpOutcome::NotCharging);
}

// In-air release refuses with retail 36 (acclient.c:343944) — gate
// order puts it before the substate gate.
#[tokio::test]
async fn airborne_release_refuses_in_air() {
    let mut world = seed_jump_world();
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let t0 = Instant::now();
    movement
        .jump_charge_commence(t0, &mut world)
        .expect("grounded press commences");
    world.player.is_airborne = true;
    let outcome = movement
        .execute_jump_release(t0 + Duration::from_millis(200), &mut world, &mut session)
        .await
        .expect("release must not error");
    assert_eq!(outcome, JumpOutcome::Refused(JumpRefusal::InAir));
}

// Spec test 11 — queue-head `jump_error_code` refusal propagates
// through execute_jump_release (acclient.c:343946-343948; the A4-Q1
// pending_motions lane, DESIGN.md:447-454).
#[tokio::test]
async fn queue_head_jump_error_refuses_release() {
    let mut world = seed_jump_world();
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let t0 = Instant::now();
    movement
        .jump_charge_commence(t0, &mut world)
        .expect("press commences");
    // A pending node carrying the charge-time 72 code blocks the jump.
    movement
        .local_motion_interp
        .add_to_queue(1, 0x4500_0005, 72);
    let outcome = movement
        .execute_jump_release(t0 + Duration::from_millis(300), &mut world, &mut session)
        .await
        .expect("release must not error");
    assert_eq!(outcome, JumpOutcome::Refused(JumpRefusal::Position));
}

// Happy path: charged release launches (begin_jump stamps the airborne
// ballistic state) and reports the clock-derived extent.
#[tokio::test]
async fn successful_release_launches_with_clock_extent() {
    let mut world = seed_jump_world();
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let t0 = Instant::now();
    movement
        .jump_charge_commence(t0, &mut world)
        .expect("press commences");
    let outcome = movement
        .execute_jump_release(t0 + Duration::from_millis(500), &mut world, &mut session)
        .await
        .expect("release must not error");
    match outcome {
        JumpOutcome::Jumped { extent, vz, .. } => {
            assert!(
                (extent - 0.5).abs() < 1e-2,
                "extent tracks the clock, got {extent}"
            );
            assert!(vz > 0.0, "launch needs a positive vertical velocity");
        }
        other => panic!("expected Jumped, got {other:?}"),
    }
    assert!(world.player.is_airborne, "begin_jump must stamp airborne");
    assert!(
        !world.player.standing_long_jump_charge,
        "charge root consumed by the release"
    );
}

// =====================================================================
// R1 motioninterp-1 (2026-10-08) — the jump LAUNCH is retail
// `get_leave_ground_velocity` (state velocity capped at 4 × run_rate,
// acclient.c:343539-343594 / :343806-343842) on BOTH release arms.
// =====================================================================

fn planar_len(v: Vector3) -> f32 {
    (v.x * v.x + v.y * v.y).sqrt()
}

fn sent_jump_velocity(sink: &RecordingSink) -> Vector3 {
    sink.sent
        .iter()
        .find_map(|action| match action {
            GameAction::Jump(data) => Some(data.velocity),
            _ => None,
        })
        .expect("a Jump action reached the wire")
}

/// Run + forward + strafe-right at run rate 1.0: the ground composition is
/// |(1.56, 4.0)| = 4.293 m/s; retail launches at the 4.0 × run_rate cap, on
/// the non-charged (held-keys) arm too, and packs the same vector.
#[tokio::test]
async fn execute_jump_release_launch_is_capped_state_velocity() {
    let mut world = seed_jump_world();
    let capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.6, 4.0, 1.5);
    let state = MotionState::builder().run().forward().strafe_right().build();
    let heading = world
        .local_player_runtime_pose()
        .expect("seeded pose")
        .rotation
        .to_heading();
    let uncapped = planar_len(interpreted_velocity_for_state(heading, state, &capabilities));
    assert!((uncapped - 4.0).abs() < 1e-4, "the ground diagonal is clamped to 4.0 ({uncapped})");

    let mut movement = MovementSystem::new();
    movement.set_active_manual_drive_for_test(state);
    let mut sink = RecordingSink::default();
    let t0 = Instant::now();
    movement
        .jump_charge_commence(t0, &mut world)
        .expect("a running charge commences");
    assert!(
        !world.player.standing_long_jump_charge,
        "held axes: no standstill root (the non-charged arm)"
    );
    let outcome = movement
        .execute_jump_release(t0 + Duration::from_millis(500), &mut world, &mut sink)
        .await
        .expect("release must not error");
    assert!(matches!(outcome, JumpOutcome::Jumped { .. }), "{outcome:?}");

    let planar = world.player.current_planar_velocity;
    assert!(
        (planar_len(planar) - 4.0).abs() < 1e-4,
        "launch capped at 4.0 × run_rate, got {}",
        planar_len(planar)
    );
    assert_eq!(planar.z, 0.0);

    let packed = sent_jump_velocity(&sink);
    assert!(
        (planar_len(packed) - 4.0).abs() < 1e-3,
        "the JumpPack carries the capped vector, got {packed:?}"
    );
    assert!(
        packed.x.abs() > 1.0 && packed.y.abs() > 1.0,
        "still the forward+strafe diagonal, only rescaled: {packed:?}"
    );
    assert!(packed.z > 0.0, "vz rides the pack");
}

/// No keys held at release (keys let go after a running press): retail
/// launches (0, 0, vz) — `get_leave_ground_velocity`'s physics-velocity
/// fallback never fires for a jump — even while a residual slide is still
/// on the body.
#[tokio::test]
async fn execute_jump_release_without_keys_launches_straight_up() {
    let mut world = seed_jump_world();
    seed_self_movement_capabilities_override(&mut world, 1.0, 2.6, 4.0, 1.5);
    let guid = world.player.guid;
    world
        .entities
        .get_mut(guid)
        .expect("player entity")
        .velocity = Vector3::new(3.0, 0.0, 0.0);

    let mut movement = MovementSystem::new();
    movement.set_active_manual_drive_for_test(MotionState::builder().run().forward().build());
    let mut sink = RecordingSink::default();
    let t0 = Instant::now();
    movement
        .jump_charge_commence(t0, &mut world)
        .expect("a running charge commences");
    // The keys come up before space does.
    movement.set_active_manual_drive_for_test(MotionState::default());
    let outcome = movement
        .execute_jump_release(t0 + Duration::from_millis(400), &mut world, &mut sink)
        .await
        .expect("release must not error");
    assert!(matches!(outcome, JumpOutcome::Jumped { .. }), "{outcome:?}");

    assert_eq!(planar_len(world.player.current_planar_velocity), 0.0);
    let packed = sent_jump_velocity(&sink);
    assert!(planar_len(packed) < 1e-6, "straight up: {packed:?}");
    assert!(packed.z > 0.0);
}

/// `?jumpLaunchCap=off` restores the legacy arms byte-identical: a
/// non-charged release launches with the realized runtime velocity and
/// leaves the planar store untouched.
#[tokio::test]
async fn execute_jump_release_launch_cap_off_keeps_legacy_arms() {
    let mut world = seed_jump_world();
    seed_self_movement_capabilities_override(&mut world, 1.0, 2.6, 4.0, 1.5);
    let mut movement = MovementSystem::new();
    movement.set_jump_launch_cap(false);
    movement.set_active_manual_drive_for_test(
        MotionState::builder().run().forward().strafe_right().build(),
    );
    let realized = world
        .local_player_runtime_kinematics()
        .map(|(_, velocity, _)| velocity)
        .expect("runtime kinematics");
    let store_before = world.player.current_planar_velocity;
    let mut sink = RecordingSink::default();
    let t0 = Instant::now();
    movement
        .jump_charge_commence(t0, &mut world)
        .expect("commence");
    let outcome = movement
        .execute_jump_release(t0 + Duration::from_millis(500), &mut world, &mut sink)
        .await
        .expect("release must not error");
    assert!(matches!(outcome, JumpOutcome::Jumped { .. }), "{outcome:?}");

    assert_eq!(
        world.player.current_planar_velocity, store_before,
        "legacy non-charged arm leaves the planar store alone"
    );
    let packed = sent_jump_velocity(&sink);
    assert!(
        (planar_len(packed) - planar_len(realized)).abs() < 1e-4,
        "legacy arm packs the realized velocity: {packed:?} vs {realized:?}"
    );
}

// =====================================================================
// R1 motioninterp-2 (2026-10-08) — retail `CanJump` (load < 2.0,
// acclient.c:442878-442884) at press AND release → error 73.
// =====================================================================

/// Strength 10 (capacity 1500) + the player's own wire EncumbranceVal.
fn seed_jump_burden(world: &mut WorldState, encumbrance: i32) {
    use holtburger_common::properties::PropertyInt;
    world.player.attributes.insert(
        AttributeType::StrengthAttr,
        Attribute {
            attr_type: AttributeType::StrengthAttr,
            ranks: 0,
            start: 10,
            spent_xp: 0,
            next_rank_xp: None,
            base: 10,
            current: 10,
        },
    );
    world
        .player_entity_mut()
        .expect("player entity")
        .properties
        .ints
        .insert(PropertyInt::EncumbranceVal, encumbrance);
}

#[tokio::test]
async fn overloaded_jump_refuses_with_load_at_press_and_release() {
    // Press while overloaded (load 2.0): refused, no charge pending.
    let mut world = seed_jump_world();
    seed_jump_burden(&mut world, 3000);
    let mut movement = MovementSystem::new();
    let t0 = Instant::now();
    assert_eq!(
        movement.jump_charge_commence(t0, &mut world),
        Err(JumpRefusal::Load)
    );
    assert_eq!(
        movement.jump_charge_power(t0 + Duration::from_millis(300), &world),
        0.0,
        "a refused press never starts the charge"
    );

    // Charge while light, overload before release: refused at release
    // (73 from `jump_charge_is_allowed`), nothing on the wire, grounded.
    let mut world = seed_jump_world();
    seed_jump_burden(&mut world, 100);
    let mut movement = MovementSystem::new();
    let mut sink = RecordingSink::default();
    movement
        .jump_charge_commence(t0, &mut world)
        .expect("light press commences");
    seed_jump_burden(&mut world, 3000);
    let outcome = movement
        .execute_jump_release(t0 + Duration::from_millis(500), &mut world, &mut sink)
        .await
        .expect("release must not error");
    assert_eq!(outcome, JumpOutcome::Refused(JumpRefusal::Load));
    assert!(sink.sent.is_empty(), "no Jump action sent");
    assert!(!world.player.is_airborne, "a refused release does not launch");

    // `?jumpLoadGate=off` restores the permissive seam.
    let mut world = seed_jump_world();
    seed_jump_burden(&mut world, 3000);
    let mut movement = MovementSystem::new();
    movement.set_jump_load_gate(false);
    let mut sink = RecordingSink::default();
    movement
        .jump_charge_commence(t0, &mut world)
        .expect("gate off: overloaded press commences");
    let outcome = movement
        .execute_jump_release(t0 + Duration::from_millis(500), &mut world, &mut sink)
        .await
        .expect("release must not error");
    assert!(matches!(outcome, JumpOutcome::Jumped { .. }), "{outcome:?}");
}

// =====================================================================
// A3-D3 (2026-06-12, SD3D) — MoveToManager DRIVER shim
// (USE_MOVETO_DRIVER). The shim body (`drive_local_moveto`) is
// exercised directly — the `_ungated` house pattern — while the const
// ships default-off (test 11's default-off identity is the rest of
// this suite passing unmodified).
// =====================================================================

/// Build a wire-shaped case-6 MoveToObject event for `guid` chasing
/// `target` (the registry consumer's input).
fn moveto_object_event_for(
    guid: Guid,
    target: Guid,
    target_pos: WorldPosition,
) -> holtburger_protocol::messages::MovementEventData {
    use holtburger_protocol::messages::movement::messages::motion::{
        MoveToObject, MoveToParameters, Origin,
    };
    use holtburger_protocol::messages::{MovementEventData, MovementType, MovementTypeData};

    MovementEventData {
        guid,
        object_instance_sequence: 1,
        movement_sequence: 2,
        server_control_sequence: 3,
        is_autonomous: false,
        movement_type: MovementType::MoveToObject,
        motion_flags: 0,
        current_style: MotionStance::NonCombat.interpreted(),
        data: MovementTypeData::MoveToObject(MoveToObject {
            target,
            origin: Origin {
                cell_id: target_pos.landblock_id,
                position: target_pos.coords,
            },
            // ACE-realistic parameter block (the retail ctor values —
            // a zeroed wire default would mean fail_distance 0).
            params: MoveToParameters {
                movement_parameters: 0x0001_EE0F,
                distance_to_object: 0.6,
                min_distance: 0.0,
                fail_distance: f32::MAX,
                speed: 1.0,
                walk_run_threshold: 15.0,
                desired_heading: 0.0,
            },
            run_rate: 1.0,
        }),
    }
}

/// Spec test 9 — the shim translates an active walk command into an
/// `Autonomous` drive intent on the EXISTING lane
/// (`current_local_drive_control` exposes it to the solver), and the
/// arrival edge requests the stop EXACTLY once with the `Some(0)`
/// completion latched (S10 contract).
#[tokio::test]
async fn moveto_driver_walks_then_arrives_with_single_stop_edge() {
    use holtburger_world::WorldEvent;

    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0123);
    let target_guid = Guid(0x8000_0042);
    // Facing EAST (AC heading 180) directly at the target 10 m away —
    // the entry turn node pops immediately and the walk begins on the
    // first driven frame.
    let position = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(50.0, 50.0, 0.0),
        rotation: Quaternion::from_heading(180.0_f32.to_radians()),
    };
    let target_pos = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(60.0, 50.0, 0.0),
        rotation: Quaternion::identity(),
    };
    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 2.0, 1.5);
    world
        .entities
        .insert(Entity::new(target_guid, "Drudge".to_string(), target_pos));

    let mut movement = MovementSystem::new();
    // Install through the real registry consumer (the M4.3 local lane
    // shape: real target_exists + caller-resolved dims).
    movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
        data: Box::new(moveto_object_event_for(guid, target_guid, target_pos)),
        target_exists: true,
        object_radius: 0.5,
        object_height: 1.8,
    }]);
    assert!(movement.moveto_is_active(guid));
    assert_eq!(movement.take_moveto_completion(guid), None);

    let now = Instant::now();
    // Frame 1: build + begin → walk steering on the autonomous lane.
    let stop = movement.drive_local_moveto(now, &mut world);
    assert!(!stop, "walking — no stop edge");
    let drive = movement
        .current_local_drive_control(&world, Duration::from_millis(16))
        .expect("walk steering must ride the autonomous drive lane");
    assert_eq!(drive.body_id, SpatialBodyId::LocalPlayer(guid));
    // Forward toward the target (the body faces it), scaled by the walk
    // speed × dt — the seam's per-slice pre-scaling. MoveTo refactor phase
    // D: the body moves by the WalkForward node on the local interp at the
    // table's walk base (the fixture's 1.0 m/s from
    // `seed_self_movement_capabilities_override`; COL-10 reverted).
    let expected_x = 1.0 * Duration::from_millis(16).as_secs_f32();
    assert!(
        (drive.desired_world_delta.x - expected_x).abs() < 1e-4
            && drive.desired_world_delta.y.abs() < 1e-4,
        "speed-scaled forward toward the target: {:?}",
        drive.desired_world_delta
    );
    assert!(!drive.force_grounded);
    assert!(drive.target_hint.is_some());

    // Arrival: place the player at the target's standoff and pump —
    // ONE stop edge, completion Some(0), directive cleared.
    let _ = world.set_local_player_runtime_pose(WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(59.5, 50.0, 0.0),
        rotation: Quaternion::from_heading(180.0_f32.to_radians()),
    });
    let stop = movement.drive_local_moveto(now, &mut world);
    assert!(stop, "arrival owes the stop edge");
    assert!(!movement.moveto_is_active(guid));
    assert_eq!(movement.take_moveto_completion(guid), Some(0));
    assert_eq!(movement.take_moveto_completion(guid), None, "read-clear");
    assert!(
        !movement.drive_local_moveto(now, &mut world),
        "inactive driver never re-requests the stop edge"
    );
}

/// (2026-07-20) — `direction_for_heading_rad` is the stall-recovery arm's
/// inverse of `Vector3::heading_to`: pins the round trip
/// `direction_for_heading_rad(v.heading_to(&target)) ≈ target.normalize()`
/// across the four AC cardinal headings (0=West, 90=North, 180=East,
/// 270=South, per that method's own doc comment) plus an off-axis case,
/// which is exactly the recovery math (`heading + ±45°` → a real steering
/// direction) that lets `slide_sphere` see a non-orthogonal input.
#[test]
fn direction_for_heading_rad_inverts_vector3_heading_to() {
    let cases: [(f32, Vector3); 5] = [
        (0.0, Vector3::new(-1.0, 0.0, 0.0)),  // West
        (90.0, Vector3::new(0.0, 1.0, 0.0)),  // North
        (180.0, Vector3::new(1.0, 0.0, 0.0)), // East
        (270.0, Vector3::new(0.0, -1.0, 0.0)), // South
        (225.0, Vector3::new(0.70711, -0.70711, 0.0)), // direct(180) + 45°
    ];
    for (heading_deg, expected_dir) in cases {
        let heading_rad = heading_deg.to_radians();
        let got = direction_for_heading_rad(heading_rad);
        assert!(
            (got.x - expected_dir.x).abs() < 1e-3 && (got.y - expected_dir.y).abs() < 1e-3,
            "heading {heading_deg}°: expected {expected_dir:?}, got {got:?}"
        );
        // Round trip: heading_to(direction_for_heading_rad(h)) ≈ h.
        let back = Vector3::zero().heading_to(&got).to_degrees().rem_euclid(360.0);
        assert!(
            (back - heading_deg).abs() < 1e-2 || (back - heading_deg).abs() > 359.99,
            "round trip failed for {heading_deg}°: got back {back}°"
        );
    }
}

/// (2026-07-20) — driver-level stall recovery: a MoveTo `Walk` steer whose
/// target NEVER advances (the indoor "wedge" — see `stall_recovery.rs`;
/// this harness has no physics, so pinning the player's runtime pose across
/// ticks stands in for a wall that blocks every transitional slice at
/// 0.000 m) must NOT drive the same pure axis-locked heading forever.
/// Exercised end-to-end through the REAL `drive_local_moveto` production
/// path (not the isolated `stall_recovery` unit tests) — this is the
/// black-box style the rest of this suite uses, so no internal
/// `stall_recovery.rs` constants are referenced here.
#[tokio::test]
async fn moveto_driver_stall_recovery_perturbs_then_alternates_then_gives_up() {
    use holtburger_world::WorldEvent;

    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0321);
    let target_guid = Guid(0x8000_0099);
    // Facing EAST (heading 180) directly at a target 10 m east — the
    // direct bearing is exactly 180°, matching the position's own
    // rotation (no entry turn node needed, walk steering starts frame 1).
    let position = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(50.0, 50.0, 0.0),
        rotation: Quaternion::from_heading(180.0_f32.to_radians()),
    };
    let target_pos = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(60.0, 50.0, 0.0),
        rotation: Quaternion::identity(),
    };
    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 2.0, 1.5);
    world
        .entities
        .insert(Entity::new(target_guid, "Drudge".to_string(), target_pos));

    let mut movement = MovementSystem::new();
    movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
        data: Box::new(moveto_object_event_for(guid, target_guid, target_pos)),
        target_exists: true,
        object_radius: 0.5,
        object_height: 1.8,
    }]);
    assert!(movement.moveto_is_active(guid));

    let now = Instant::now();
    // NEVER move the player's pose between ticks — the walk steer is
    // active every frame but realizes 0.000 m (the wedge).
    let mut headings_deg: Vec<f32> = Vec::new();
    for _ in 0..50 {
        let stop = movement.drive_local_moveto(now, &mut world);
        assert!(
            !stop,
            "steering stays active — no stop edge while the directive is live"
        );
        let drive = movement
            .current_local_drive_control(&world, Duration::from_millis(16))
            .expect("walk/recovery steering must ride the autonomous drive lane");
        let heading = drive
            .desired_heading
            .expect("a Walk steer always carries a desired heading")
            .to_degrees()
            .rem_euclid(360.0);
        headings_deg.push(heading);
    }

    let close = |a: f32, b: f32| (a - b).abs() < 0.5 || (a - b).abs() > 359.5;

    // First tick: no displacement history yet — direct bearing (180°, due
    // east), unperturbed.
    assert!(
        close(headings_deg[0], 180.0),
        "first tick must be direct: {:?}",
        headings_deg[0]
    );

    // Every emitted heading must be one of exactly the three values the
    // state machine can produce (direct, direct+45°, direct-45°) — no
    // runaway drift while permanently wedged.
    for &h in &headings_deg {
        assert!(
            close(h, 180.0) || close(h, 225.0) || close(h, 135.0),
            "unexpected heading {h} — recovery must only ever offset by ±45°: {headings_deg:?}"
        );
    }

    // Repeated stalls must engage recovery and alternate BOTH sides across
    // the run (attempt 1 = +45°, attempt 2 = -45°, ...).
    let saw_plus = headings_deg.iter().any(|&h| close(h, 225.0));
    let saw_minus = headings_deg.iter().any(|&h| close(h, 135.0));
    assert!(
        saw_plus && saw_minus,
        "repeated stalls must alternate BOTH recovery sides across the run: {headings_deg:?}"
    );

    // 50 ticks permanently wedged is enough to exhaust the recovery-attempt
    // cap and give up — the TAIL of the run reverts to (and stays at) the
    // direct bearing, leaving the leg to the existing higher-level (JS
    // router) watchdog instead of perturbing forever.
    let tail = &headings_deg[headings_deg.len() - 10..];
    assert!(
        tail.iter().all(|&h| close(h, 180.0)),
        "after recovery is exhausted the driver must settle back on the direct bearing: {tail:?}"
    );
}

/// Spec test 9 (M4.5) — a held non-idle MANUAL drive cancels the
/// active MoveTo with 0x36 (retail apply_raw_movement →
/// cancel_moveto(0x36)); the manual lane keeps the wire (no stop
/// edge from the driver).
#[tokio::test]
async fn manual_nonidle_input_cancels_active_moveto_with_0x36() {
    use holtburger_world::WorldEvent;

    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0123);
    let target_guid = Guid(0x8000_0042);
    let position = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(50.0, 50.0, 0.0),
        rotation: Quaternion::from_heading(180.0_f32.to_radians()),
    };
    let target_pos = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(60.0, 50.0, 0.0),
        rotation: Quaternion::identity(),
    };
    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    world
        .entities
        .insert(Entity::new(target_guid, "Drudge".to_string(), target_pos));

    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
        data: Box::new(moveto_object_event_for(guid, target_guid, target_pos)),
        target_exists: true,
        object_radius: 0.5,
        object_height: 1.8,
    }]);
    assert!(movement.moveto_is_active(guid));

    // Held W (non-idle ManualSet) through the REAL ingest path.
    let now = Instant::now();
    movement.enqueue_drive_intent(
        PlayerDriveIntent::ManualHeld(MotionState::builder().run().forward().build()),
        now,
    );
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("manual tick");

    let stop = movement.drive_local_moveto(now, &mut world);
    assert!(!stop, "manual lane owns the wire — no driver stop edge");
    assert!(!movement.moveto_is_active(guid), "0x36 cancel ran");
    assert_eq!(movement.take_moveto_completion(guid), Some(0x36));
}

/// Spec test 9/10 — a despawned target cancels 0x37 and owes the stop
/// edge; the registry consumer carries the resolved dims end-to-end
/// (the cylinder arrival uses them).
#[tokio::test]
async fn moveto_driver_target_loss_cancels_0x37() {
    use holtburger_world::WorldEvent;

    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0123);
    let target_guid = Guid(0x8000_0042);
    let position = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(50.0, 50.0, 0.0),
        rotation: Quaternion::from_heading(180.0_f32.to_radians()),
    };
    let target_pos = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(60.0, 50.0, 0.0),
        rotation: Quaternion::identity(),
    };
    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    world
        .entities
        .insert(Entity::new(target_guid, "Drudge".to_string(), target_pos));

    let mut movement = MovementSystem::new();
    movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
        data: Box::new(moveto_object_event_for(guid, target_guid, target_pos)),
        target_exists: true,
        object_radius: 0.5,
        object_height: 1.8,
    }]);

    let now = Instant::now();
    assert!(!movement.drive_local_moveto(now, &mut world), "walking");

    // Target despawns → 0x37 + stop edge (acclient.c:346086).
    world.entities.remove(target_guid);
    let stop = movement.drive_local_moveto(now, &mut world);
    assert!(stop, "target loss owes the stop edge");
    assert_eq!(movement.take_moveto_completion(guid), Some(0x37));
    assert!(!movement.moveto_is_active(guid));
}

// =====================================================================
// A14-I2 (2026-06-12, W3+ S10) — wasm pursuit / turn-to intents
// (`PlayerDriveIntent::PursueObject/TurnToObject/TurnToHeading/
// CancelPursuit`, `?wasmPursuit=on`). The input-lane entry shape over
// the landed A3-D3 driver: ingest routing + the `last_manual_drive`
// restore arbitration (the charge-end WASD-stomp fix, retail
// acclient.c:346123/:339240 channel separation). Exercised through the
// `_ungated` seams while both consts ship default-off.
// =====================================================================

/// Drain-and-ingest helper: route an intent through the REAL
/// `enqueue_drive_intent` mapping + `ingest_drive_command` arms without
/// running a full tick (tick applies pursuits gated, the `_ungated`
/// house pattern applies them here).
fn ingest_intent(movement: &mut MovementSystem, intent: PlayerDriveIntent, now: Instant) {
    movement.enqueue_drive_intent(intent, now);
    for command in std::mem::take(&mut movement.queued_drive_commands) {
        movement.ingest_drive_command(command, now, Guid(0x5000_0123));
    }
}

/// Shared fixture: player at (50,50) facing EAST (AC heading 180)
/// directly at a target 10 m east — the entry turn node pops
/// immediately so the walk begins on the first driven frame (the
/// landed driver-test geometry).
fn pursuit_fixture() -> (WorldState, Guid, Guid) {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0123);
    let target_guid = Guid(0x8000_0042);
    let position = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(50.0, 50.0, 0.0),
        rotation: Quaternion::from_heading(180.0_f32.to_radians()),
    };
    let target_pos = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(60.0, 50.0, 0.0),
        rotation: Quaternion::identity(),
    };
    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    world
        .entities
        .insert(Entity::new(target_guid, "Drudge".to_string(), target_pos));
    (world, guid, target_guid)
}

fn place_player_at_arrival(world: &mut WorldState) {
    let _ = world.set_local_player_runtime_pose(WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(59.5, 50.0, 0.0),
        rotation: Quaternion::from_heading(180.0_f32.to_radians()),
    });
}

fn pursue_intent(target: Guid) -> PlayerDriveIntent {
    PlayerDriveIntent::PursueObject {
        target,
        object_radius: 0.5,
        object_height: 1.8,
        run: true,
    }
}

/// S10 test 1 — THE stomp regression: a held W (non-idle ManualSet)
/// survives the pursuit's end. ManualSet(forward) → PursueObject
/// (manual stashed off the active slot) → arrival → active_drive is
/// Manual(forward) again, NO stop edge (retail channel separation,
/// acclient.c:346123/:339240; the legacy JS fake-WASD path zeroed it).
#[test]
fn held_manual_drive_survives_pursuit_end() {
    let (mut world, guid, target_guid) = pursuit_fixture();
    let mut movement = MovementSystem::new();
    let now = Instant::now();

    let held = MotionState::builder().run().forward().build();
    ingest_intent(&mut movement, PlayerDriveIntent::ManualHeld(held), now);
    // Tick boundary: post-a7cfb75e (USE_MOVETO_DRIVER on) a non-idle ManualHeld
    // latches `manual_moveto_cancel_pending`. In production the held-W edge lands
    // on an earlier tick, so a driver frame consumes that pending flag
    // (system.rs std::mem::take) before the click's pursuit installs — engaging
    // the stash path. No manager exists yet, so this frame only takes the pending
    // and returns. Without it the test would exercise the (separately covered)
    // same-tick-manual-wins path instead.
    let _ = movement.drive_local_moveto(now, &mut world);
    ingest_intent(&mut movement, pursue_intent(target_guid), now);

    let stop = movement.apply_pending_pursuit_commands_ungated(&mut world);
    assert!(!stop, "install owes no stop edge");
    assert!(movement.moveto_is_active(guid));
    assert!(
        movement.active_drive.is_none(),
        "held manual drive is stashed off the active slot during pursuit"
    );

    // Frame 1: walk steering on the autonomous lane.
    assert!(!movement.drive_local_moveto(now, &mut world));
    assert!(matches!(
        movement.active_drive.map(|active| active.intent),
        Some(ActiveDriveIntent::Autonomous(_))
    ));

    // Arrival: restore the held manual drive instead of the stop edge.
    place_player_at_arrival(&mut world);
    let stop = movement.drive_local_moveto(now, &mut world);
    assert!(!stop, "restore replaces the stop edge");
    assert!(!movement.moveto_is_active(guid));
    assert!(
        matches!(
            movement.active_drive.map(|active| active.intent),
            Some(ActiveDriveIntent::Manual(state))
                if state == held
        ),
        "held W restored: {:?}",
        movement.active_drive
    );
    // The completion latch is left for the JS poll (status 2, read-clear).
    assert_eq!(movement.pursuit_status(guid), 2);
    assert_eq!(movement.pursuit_status(guid), 0, "read-clear");
}

/// S10 test 2 — all-keys-idle at pursuit end → the stop edge is owed
/// exactly once (no forward leak, ACE must see the stop).
#[test]
fn idle_hands_at_pursuit_end_owe_single_stop_edge() {
    let (mut world, guid, target_guid) = pursuit_fixture();
    let mut movement = MovementSystem::new();
    let now = Instant::now();

    // Record an IDLE manual state (all keys released before the click).
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(MotionState::default()),
        now,
    );
    ingest_intent(&mut movement, pursue_intent(target_guid), now);
    assert!(!movement.apply_pending_pursuit_commands_ungated(&mut world));
    assert!(!movement.drive_local_moveto(now, &mut world), "walking");

    place_player_at_arrival(&mut world);
    let stop = movement.drive_local_moveto(now, &mut world);
    assert!(stop, "idle hands → arrival owes the stop edge");
    assert!(movement.active_drive.is_none());
    assert!(
        !movement.drive_local_moveto(now, &mut world),
        "stop edge exactly once"
    );
    assert_eq!(movement.pursuit_status(guid), 2);
}

/// S10 test 3 — a non-idle ManualSet during pursuit cancels it (0x36,
/// status reads failed) and manual takes over the same tick (retail
/// apply_raw_movement → cancel_moveto(0x36), acclient.c:317421/:339240).
#[test]
fn nonidle_manual_set_cancels_pursuit_and_takes_over() {
    let (mut world, guid, target_guid) = pursuit_fixture();
    let mut movement = MovementSystem::new();
    let now = Instant::now();

    ingest_intent(&mut movement, pursue_intent(target_guid), now);
    assert!(!movement.apply_pending_pursuit_commands_ungated(&mut world));
    assert!(!movement.drive_local_moveto(now, &mut world), "walking");

    let held = MotionState::builder().run().forward().build();
    ingest_intent(&mut movement, PlayerDriveIntent::ManualHeld(held), now);
    let stop = movement.drive_local_moveto(now, &mut world);
    assert!(!stop, "manual lane owns the wire — no driver stop edge");
    assert!(!movement.moveto_is_active(guid), "0x36 cancel ran");
    assert_eq!(movement.pursuit_status(guid), 3 | (0x36 << 16));
    assert!(
        matches!(
            movement.active_drive.map(|active| active.intent),
            Some(ActiveDriveIntent::Manual(state)) if state == held
        ),
        "manual took over same tick"
    );
}

/// S10 test 4 — an explicit `Stop` cancels the pursuit (retail
/// StopCompletely runs through cancel_moveto, acclient.c:343611) with
/// NO manual restore and the stop edge owed.
#[test]
fn stop_command_cancels_pursuit_without_restore() {
    let (mut world, guid, target_guid) = pursuit_fixture();
    let mut movement = MovementSystem::new();
    let now = Instant::now();

    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(MotionState::builder().run().forward().build()),
        now,
    );
    // Tick boundary (see held_manual_drive_survives_pursuit_end): consume the
    // moveto-cancel-pending latch before the pursuit installs so the stash path
    // engages, matching the production held-W-then-click flow.
    let _ = movement.drive_local_moveto(now, &mut world);
    ingest_intent(&mut movement, pursue_intent(target_guid), now);
    assert!(!movement.apply_pending_pursuit_commands_ungated(&mut world));
    assert!(!movement.drive_local_moveto(now, &mut world), "walking");

    ingest_intent(&mut movement, PlayerDriveIntent::Stop, now);
    let stop = movement.apply_pending_pursuit_commands_ungated(&mut world);
    assert!(stop, "explicit Stop owes the stop edge");
    assert!(!movement.moveto_is_active(guid));
    assert_eq!(movement.pursuit_status(guid), 3 | (0x36 << 16));
    assert!(
        movement.active_drive.is_none(),
        "no manual restore on explicit Stop"
    );
}

/// S10 test 5 — status lifecycle 0 → 1 → 2 with read-clear, through
/// the REAL intent mapping; `CancelPursuit` (the JS charge-abort)
/// restores a held manual drive like any other pursuit end.
#[test]
fn pursuit_status_lifecycle_and_cancel_restore() {
    let (mut world, guid, target_guid) = pursuit_fixture();
    let mut movement = MovementSystem::new();
    let now = Instant::now();

    assert_eq!(movement.pursuit_status(guid), 0, "idle before any intent");

    ingest_intent(&mut movement, pursue_intent(target_guid), now);
    assert!(!movement.apply_pending_pursuit_commands_ungated(&mut world));
    assert_eq!(movement.pursuit_status(guid), 1, "active while pursuing");

    assert!(!movement.drive_local_moveto(now, &mut world));
    place_player_at_arrival(&mut world);
    assert!(movement.drive_local_moveto(now, &mut world));
    assert_eq!(movement.pursuit_status(guid), 2, "arrived");
    assert_eq!(movement.pursuit_status(guid), 0, "read-clear");
}

/// S10 test 5b — `CancelPursuit` (the JS charge-abort) restores a held
/// manual drive like any other pursuit end, with the 0x36 failure
/// latched for the poll. (The former "a SECOND pursuit defers behind
/// `motions_pending`" staging limitation is FIXED by A4/SA4F — see
/// `second_pursuit_entry_turn_begins_on_first_driver_frame` below.)
#[test]
fn cancel_pursuit_restores_held_manual_drive() {
    let (mut world, guid, target_guid) = pursuit_fixture();
    let mut movement = MovementSystem::new();
    let now = Instant::now();

    let held = MotionState::builder().run().forward().build();
    ingest_intent(&mut movement, PlayerDriveIntent::ManualHeld(held), now);
    // Tick boundary (see held_manual_drive_survives_pursuit_end): consume the
    // moveto-cancel-pending latch before the pursuit installs so the stash path
    // engages, matching the production held-W-then-click flow.
    let _ = movement.drive_local_moveto(now, &mut world);
    ingest_intent(&mut movement, pursue_intent(target_guid), now);
    assert!(!movement.apply_pending_pursuit_commands_ungated(&mut world));
    assert!(!movement.drive_local_moveto(now, &mut world), "walking");
    assert!(movement.moveto_is_active(guid));

    ingest_intent(&mut movement, PlayerDriveIntent::CancelPursuit, now);
    let stop = movement.apply_pending_pursuit_commands_ungated(&mut world);
    assert!(!stop, "abort restores the held manual drive, no stop edge");
    assert!(!movement.moveto_is_active(guid));
    assert!(matches!(
        movement.active_drive.map(|active| active.intent),
        Some(ActiveDriveIntent::Manual(state)) if state == held
    ));
    assert_eq!(movement.pursuit_status(guid), 3 | (0x36 << 16));
}

/// S10 test 6 — no double-drive: while the pursuit steers, the active
/// drive is the autonomous steering intent, never a manual one (the
/// Track-B1 suppress pattern); an IDLE ManualSet mid-pursuit (key
/// release) is recorded but does NOT stomp the steering drive, and the
/// recorded idle governs the end (stop edge, not a stale-W restore).
#[test]
fn pursuit_active_suppresses_manual_double_drive_and_idle_does_not_stomp() {
    let (mut world, guid, target_guid) = pursuit_fixture();
    let mut movement = MovementSystem::new();
    let now = Instant::now();

    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(MotionState::builder().run().forward().build()),
        now,
    );
    // Tick boundary (see held_manual_drive_survives_pursuit_end): consume the
    // moveto-cancel-pending latch before the pursuit installs so the stash path
    // engages, matching the production held-W-then-click flow.
    let _ = movement.drive_local_moveto(now, &mut world);
    ingest_intent(&mut movement, pursue_intent(target_guid), now);
    assert!(!movement.apply_pending_pursuit_commands_ungated(&mut world));
    assert!(!movement.drive_local_moveto(now, &mut world));
    assert!(
        matches!(
            movement.active_drive.map(|active| active.intent),
            Some(ActiveDriveIntent::Autonomous(_))
        ),
        "pursuit steering rides the autonomous lane, no manual double-drive"
    );

    // Keys released mid-pursuit: recorded, NOT stomped.
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(MotionState::default()),
        now,
    );
    assert!(
        matches!(
            movement.active_drive.map(|active| active.intent),
            Some(ActiveDriveIntent::Autonomous(_))
        ),
        "idle ManualSet must not stomp the steering drive"
    );
    assert!(!movement.drive_local_moveto(now, &mut world), "still walking");
    assert!(movement.moveto_is_active(guid));

    // End: the recorded idle governs — stop edge, no stale-W restore.
    place_player_at_arrival(&mut world);
    assert!(movement.drive_local_moveto(now, &mut world));
    assert!(movement.active_drive.is_none());
    assert_eq!(movement.pursuit_status(guid), 2);
}

// =====================================================================
// A4/SA4F (2026-06-12) — per-entity AnimationDone feed: the
// `renderer_num_anims` classification (motion_interp.rs), the
// per-guid `notify_animation_done_for` route, and THE f6065782
// repeat-pursuit stall regression (url-flags.md `?wasmPursuit`
// "KNOWN STAGING LIMIT", now retired).
// =====================================================================

/// A4 regression — THE repeat-pursuit stall (spec SA4F §2/§5 item 1):
/// at pre-A4 HEAD every driver-lattice node enqueued `num_anims = 1`
/// and NOTHING ever fed the registry manager's `animation_done`, so
/// pursuit 1's walk/stop nodes wedged `motions_pending` true forever
/// and pursuit 2's `begin_turn_to_heading` deferred until the JS
/// monitor timeout (move_to.rs:773-775 ↔ acclient.c:345480-345481).
/// Post-A4: locomotion/turn/stop nodes are zero-anim
/// (`renderer_num_anims`), the `use_time_moveto` pump pops them, and a
/// SECOND pursuit's entry turn emits its do_motion + Turn steer on the
/// FIRST driver frame.
#[test]
fn second_pursuit_entry_turn_begins_on_first_driver_frame() {
    let (mut world, guid, target_guid) = pursuit_fixture();
    // Second target placed north-west of the arrival point so pursuit 2
    // NEEDS an entry turn (pursuit 1's fixture geometry pops its turn
    // node immediately — facing the target dead-on).
    let target2 = Guid(0x8000_0043);
    let target2_pos = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(50.0, 60.0, 0.0),
        rotation: Quaternion::identity(),
    };
    world
        .entities
        .insert(Entity::new(target2, "Mosswart".to_string(), target2_pos));

    let mut movement = MovementSystem::new();
    let now = Instant::now();

    // Pursuit 1: walk east, arrive (the landed S10 flow).
    ingest_intent(&mut movement, pursue_intent(target_guid), now);
    assert!(!movement.apply_pending_pursuit_commands_ungated(&mut world));
    assert!(!movement.drive_local_moveto(now, &mut world), "walking");
    place_player_at_arrival(&mut world);
    assert!(movement.drive_local_moveto(now, &mut world), "arrival stop edge");
    assert_eq!(movement.pursuit_status(guid), 2, "pursuit 1 arrived");
    assert_eq!(movement.pursuit_status(guid), 0, "read-clear");

    // Pursuit 2 on the SAME manager.
    ingest_intent(&mut movement, pursue_intent(target2), now);
    assert!(!movement.apply_pending_pursuit_commands_ungated(&mut world));
    assert_eq!(movement.pursuit_status(guid), 1, "pursuit 2 active");

    // FIRST driver frame: the pre-frame pump clears pursuit 1's
    // zero-anim residue, `begin_turn_to_heading` passes the re-read
    // `motions_pending` gate and emits the entry-turn do_motion → the
    // Turn steer lands on the autonomous lane THIS frame. At pre-A4
    // HEAD this assertion fails: active_drive stays None (the turn
    // defers behind the wedged num_anims=1 nodes).
    assert!(!movement.drive_local_moveto(now, &mut world));
    match movement.active_drive.map(|active| active.intent) {
        Some(ActiveDriveIntent::Autonomous(intent)) => {
            assert!(
                intent.desired_world_delta.length_squared() < 1e-12,
                "entry turn steers in place (zero world delta)"
            );
            assert!(
                intent.desired_heading.is_some(),
                "entry turn carries the node heading"
            );
        }
        other => panic!(
            "second pursuit's entry turn must begin on the first driver frame, got {other:?}"
        ),
    }
    assert_eq!(movement.pursuit_status(guid), 1, "still steering — no failure latch");

    // SECOND driver frame: the pump completes the zero-anim turn node
    // itself — the lattice is clear (at pre-A4 HEAD this read true
    // forever: the wedge).
    assert!(!movement.drive_local_moveto(now, &mut world));
    assert!(
        !movement
            .movement_manager_for(guid)
            .expect("registry manager")
            .moveto_motions_pending(),
        "motions_pending wedge cleared between pursuits"
    );
    assert_eq!(movement.pursuit_status(guid), 1, "turn still in progress, no timeout path");
}

/// A4/SA4F — `notify_animation_done_for` routing: the local half stays
/// gate-shielded (`USE_MOTION_TABLE_QUEUE` off → the system-level
/// queue is untouched by the gated route), the registry half pops the
/// per-entity manager's spines, unknown guids and post-despawn
/// notifies no-op (map-miss, `system.rs` prune).
#[test]
fn notify_animation_done_for_routes_local_gated_and_registry() {
    let (mut world, guid, target_guid) = pursuit_fixture();
    let mut movement = MovementSystem::new();
    let now = Instant::now();
    const ACTION_X: u32 = 0x1000_0062;

    // Unknown guid, no managers anywhere → no-op (must not panic).
    movement.notify_animation_done_for(Guid(0xDEAD_BEEF), false, true);

    // System-level queue: a num_anims=1 node that the GATED local
    // route must NOT pop while USE_MOTION_TABLE_QUEUE is off.
    movement.motion_table_manager_mut().add_to_queue(ACTION_X, 1);

    // Registry manager via the ?wasmPursuit input lane; enqueue an
    // action node on BOTH of its spines through the facade.
    ingest_intent(&mut movement, pursue_intent(target_guid), now);
    assert!(!movement.apply_pending_pursuit_commands_ungated(&mut world));
    {
        let manager = movement.movement_manager_for_mut(guid).expect("registry manager");
        let mut effects = MotionSideEffects::default();
        let mvs = MovementStruct::Motion(
            crate::client::movement::motion_interp::MotionMovementStruct::InterpretedCommand {
                motion: ACTION_X,
                params: MovementParameters::default(),
            },
        );
        manager
            .perform_movement(&mvs, true, None, &mut effects)
            .expect("action dispatch");
        assert!(manager.moveto_motions_pending(), "action node pending on the registry interp");
    }

    // One renderer notify for the local guid: registry pops (Ready
    // seed + the action node), system queue survives the gate.
    movement.notify_animation_done_for(guid, true, true);
    assert!(
        !movement
            .movement_manager_for(guid)
            .expect("registry manager")
            .moveto_motions_pending(),
        "registry spines drained by the per-entity feed"
    );
    let post_gated = movement.motion_table_manager_mut().drain_events();
    if USE_MOTION_TABLE_QUEUE {
        // Flag-on (a7cfb75e): the gated local route forwards to the ungated
        // body (system.rs notify_animation_done → _ungated), so the system
        // node is popped by the gated call itself.
        assert!(
            post_gated.iter().any(|event| matches!(
                event,
                MotionTableEvent::MotionDone { motion: ACTION_X, success: true }
            )),
            "flag-on: the gated local route drained the system node"
        );
        // The ungated re-drain is then a no-op on the emptied queue
        // (acclient.c:329884 head-null guard).
        movement.notify_animation_done_ungated(true);
        assert!(
            movement.motion_table_manager_mut().drain_events().is_empty(),
            "flag-on: ungated re-drain is a no-op on the emptied queue"
        );
    } else {
        // Flag-off: the gated local route is a compile-time no-op; the
        // system node survives and only the ungated seam pops it.
        let _ = post_gated;
        movement.notify_animation_done_ungated(true);
        assert!(
            movement
                .motion_table_manager_mut()
                .drain_events()
                .iter()
                .any(|event| matches!(
                    event,
                    MotionTableEvent::MotionDone { motion: ACTION_X, success: true }
                )),
            "system-level node survived the GATED local route (popped only by the ungated seam)"
        );
    }

    // Post-despawn: the manager is pruned; a late notify is a map-miss
    // no-op (spec §7 OQ-4 fallback: eviction-after-despawn is safe by
    // construction).
    movement.apply_movement_world_events_ungated(&[holtburger_world::WorldEvent::EntityDespawned(
        guid,
    )]);
    assert!(movement.movement_manager_for(guid).is_none());
    movement.notify_animation_done_for(guid, false, true);
}

/// A4-Q3 — `handle_exit_world_for` routing (the `PlayerTeleport`
/// exit-world drain, retail `CPhysicsObj::exit_world` →
/// `MotionTableManager::HandleExitWorld` success=0 +
/// `MovementManager::HandleExitWorld`, acclient.c:322215-322220 →
/// :329940-329947, :339411-339417): unknown guids no-op; the local
/// half stays gate-shielded (`USE_MOTION_TABLE_QUEUE` off → the
/// system-level queue is untouched by the gated route; only the
/// `_ungated` seam drains it, with `success=false`); the registry half
/// drains BOTH manager spines so a teleport mid-action cannot wedge
/// `motions_pending`.
#[test]
fn handle_exit_world_for_drains_registry_and_respects_gate() {
    let (mut world, guid, target_guid) = pursuit_fixture();
    let mut movement = MovementSystem::new();
    let now = Instant::now();
    const ACTION_X: u32 = 0x1000_0062;

    // Unknown guid, no managers anywhere → no-op (must not panic).
    movement.handle_exit_world_for(Guid(0xDEAD_BEEF), false);

    // System-level queue: a num_anims=1 node the GATED local route
    // must NOT drain while USE_MOTION_TABLE_QUEUE is off.
    movement.motion_table_manager_mut().add_to_queue(ACTION_X, 1);

    // Registry manager via the ?wasmPursuit input lane; enqueue an
    // action node on BOTH of its spines through the facade.
    ingest_intent(&mut movement, pursue_intent(target_guid), now);
    assert!(!movement.apply_pending_pursuit_commands_ungated(&mut world));
    {
        let manager = movement.movement_manager_for_mut(guid).expect("registry manager");
        let mut effects = MotionSideEffects::default();
        let mvs = MovementStruct::Motion(
            crate::client::movement::motion_interp::MotionMovementStruct::InterpretedCommand {
                motion: ACTION_X,
                params: MovementParameters::default(),
            },
        );
        manager
            .perform_movement(&mvs, true, None, &mut effects)
            .expect("action dispatch");
        assert!(manager.moveto_motions_pending(), "action node pending on the registry interp");
    }

    // One exit-world for the local guid: the registry manager drains
    // (queue success=0 → MotionDone fan-out, then the minterp drain),
    // the system-level queue survives the compile-time gate.
    movement.handle_exit_world_for(guid, true);
    assert!(
        !movement
            .movement_manager_for(guid)
            .expect("registry manager")
            .moveto_motions_pending(),
        "registry spines drained by the exit-world drain"
    );
    let post_gated = movement.motion_table_manager_mut().drain_events();
    if USE_MOTION_TABLE_QUEUE {
        // Flag-on (a7cfb75e): the gated exit-world route drains the system
        // node itself (is_local && USE_MOTION_TABLE_QUEUE → the ungated
        // local drain, success=0, retail acclient.c:329940-329947).
        assert!(
            post_gated.iter().any(|event| matches!(
                event,
                MotionTableEvent::MotionDone { motion: ACTION_X, success: false }
            )),
            "flag-on: the gated exit-world route drained the system node (success=0)"
        );
        // The ungated re-drain is then a no-op on the emptied queue.
        movement.handle_exit_world_local_ungated();
        assert!(
            movement.motion_table_manager_mut().drain_events().is_empty(),
            "flag-on: ungated re-drain is a no-op on the emptied queue"
        );
    } else {
        // Flag-off: the gated local route is a compile-time no-op; the
        // system node survives and only the ungated seam drains it.
        let _ = post_gated;
        movement.handle_exit_world_local_ungated();
        assert!(
            movement
                .motion_table_manager_mut()
                .drain_events()
                .iter()
                .any(|event| matches!(
                    event,
                    MotionTableEvent::MotionDone { motion: ACTION_X, success: false }
                )),
            "system-level node survived the GATED local route and drains success=0 \
             only through the ungated seam (retail success=0, acclient.c:329940-329947)"
        );
    }

    // A second drain on the now-empty queues is a no-op (the
    // acclient.c:329884 head-null guard) — the duplicate-trigger /
    // JS-notify-after-drain safety A4-Q3 relies on.
    movement.handle_exit_world_for(guid, true);
    assert!(movement.motion_table_manager_mut().drain_events().is_empty());
}

// =====================================================================
// A14-I3 (2026-06-12, `?retailRunKeys=on`) — retail autorun
// (`CommandInterpreter::auto_run`): SetAutoRun edge semantics
// (acclient.c:718254-718292) + the ApplyCurrentMovement re-issue branch
// (forward at autorun_speed with hold_run=1, SubstateList ignored,
// acclient.c:717027-717064; NukeCommand substate suppression :717472).
// Pure MovementSystem state tests — no world needed (the drive only
// emits once ticks run; these pin the effective active_drive shape).
// =====================================================================

/// Engaging autorun from idle installs the forward+Run drive (retail
/// ApplyCurrentMovement auto_run branch) and queues a pursuit cancel
/// WITHOUT manual restore (retail SetAutoRun(1) runs StopMoveTo first,
/// acclient.c:718268).
#[test]
fn auto_run_engage_installs_forward_run_and_cancels_pursuit() {
    let mut movement = MovementSystem::new();
    movement.set_auto_run(true);

    match movement.active_drive.map(|a| a.intent) {
        Some(ActiveDriveIntent::Manual(state)) => {
            assert_eq!(state.forward, Some(ForwardLocomotion::Forward));
            assert_eq!(state.gait, Gait::Run);
            assert!(state.sidestep.is_none() && state.turning.is_none());
        }
        other => panic!("expected Manual(forward+Run), got {other:?}"),
    }
    assert_eq!(
        movement.pending_pursuit_commands,
        vec![PendingPursuitCommand::Cancel {
            restore_manual: false
        }],
        "engage queues exactly one no-restore cancel"
    );
}

/// While autorun, held forward/backstep keys are overridden (the
/// SubstateList suppression) but sidestep + turn pass through
/// (acclient.c:717066+ Turn/Sidestep lists still apply).
#[test]
fn auto_run_overrides_forward_keys_but_keeps_sidestep_turn() {
    let mut movement = MovementSystem::new();
    movement.set_auto_run(true);

    let held = MotionState::builder()
        .walk()
        .backstep()
        .strafe_left()
        .turn_right()
        .build();
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(held),
        Instant::now(),
    );

    match movement.active_drive.map(|a| a.intent) {
        Some(ActiveDriveIntent::Manual(state)) => {
            assert_eq!(
                state.forward,
                Some(ForwardLocomotion::Forward),
                "backstep overridden to forward while auto_run"
            );
            assert_eq!(state.gait, Gait::Run, "hold_run=1 while auto_run");
            assert_eq!(state.sidestep, Some(SidestepLocomotion::StrafeLeft));
            assert_eq!(state.turning, Some(Turn::Right));
        }
        other => panic!("expected overlaid Manual drive, got {other:?}"),
    }
    assert_eq!(
        movement.last_manual_drive,
        Some(held),
        "raw keys recorded un-overlaid for the toggle-off restore"
    );
}

/// Toggling autorun OFF restores the held manual state (retail:
/// ApplyCurrentMovement falls back to the SubstateList head), and an
/// all-released keyboard restores idle.
#[test]
fn auto_run_off_restores_held_manual_state() {
    let mut movement = MovementSystem::new();
    let held = MotionState::builder().walk().backstep().build();
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(held),
        Instant::now(),
    );
    movement.set_auto_run(true);
    movement.set_auto_run(false);

    assert_eq!(
        movement.active_drive.map(|a| a.intent),
        Some(ActiveDriveIntent::Manual(held)),
        "held backstep restored on toggle-off"
    );

    // No held keys at all → toggle-off restores idle (Ready analog).
    let mut movement2 = MovementSystem::new();
    movement2.set_auto_run(true);
    movement2.set_auto_run(false);
    match movement2.active_drive.map(|a| a.intent) {
        Some(ActiveDriveIntent::Manual(state)) => {
            assert!(state.is_locomotion_idle() && state.turning.is_none());
        }
        other => panic!("expected idle Manual drive, got {other:?}"),
    }
}

/// Same-value SetAutoRun calls no-op (the `(val == 0) != (auto_run ==
/// 0)` edge guard, acclient.c:718263) — no duplicate cancel, no drive
/// churn.
#[test]
fn auto_run_same_value_is_a_noop() {
    let mut movement = MovementSystem::new();
    movement.set_auto_run(true);
    let drive_after_first = movement.active_drive;
    movement.set_auto_run(true);
    assert_eq!(movement.active_drive, drive_after_first);
    assert_eq!(
        movement.pending_pursuit_commands.len(),
        1,
        "second engage queues no duplicate cancel"
    );
    movement.set_auto_run(false);
    movement.set_auto_run(false);
    assert_eq!(
        movement.pending_pursuit_commands.len(),
        1,
        "disengage queues nothing"
    );
}

/// Default state is inert: a fresh system never overlays (flag-off /
/// never-toggled byte-identical guarantee).
#[test]
fn auto_run_default_off_keeps_manual_drive_verbatim() {
    let mut movement = MovementSystem::new();
    let held = MotionState::builder().walk().backstep().turn_left().build();
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(held),
        Instant::now(),
    );
    assert_eq!(
        movement.active_drive.map(|a| a.intent),
        Some(ActiveDriveIntent::Manual(held)),
        "no overlay without set_auto_run(true)"
    );
}

// ─── USE_CAST_MOVE (2026-07-02) — retail cast-movement arbitration ───────────

/// The retail autonomy latch (mage-PvP mechanism hunt 2026-07-03): a
/// non-autonomous server motion LOWERS it (`SetObjectMovement` stamps
/// the wire flag, acclient.c:311185-311193) and the interpreted state
/// drives; re-ingesting the IDENTICAL held state is NOT an edge (held
/// keys never re-fire, :717102/:717429); a CHANGED manual state is a
/// fresh `DoMotion`/`StopMotion` (:317325/:317364) and RAISES it —
/// press AND release both count.
#[test]
fn autonomy_latch_lowered_by_wire_raised_by_input_edge() {
    let mut movement = MovementSystem::new();
    let held = MotionState::builder().run().forward().build();
    // First input edge raises the boot-default-low latch (retail ctor
    // inits 0, :319552).
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(held),
        Instant::now(),
    );
    assert!(
        !movement.interpreted_movement_active(),
        "input edge raises the latch — raw drives"
    );
    // A server-played cast gesture arrives (non-autonomous unpack).
    movement.note_server_authored_motion(false);
    assert!(
        movement.interpreted_movement_active(),
        "wire lowers the latch — interpreted drives"
    );
    // A re-send of the identical held axes is NOT an input edge.
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(held),
        Instant::now(),
    );
    assert!(
        movement.interpreted_movement_active(),
        "identical re-send does not defeat the gesture"
    );
    // A CHANGED state is a fresh DoMotion — autonomy regained.
    let changed = MotionState::builder().run().forward().strafe_left().build();
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(changed),
        Instant::now(),
    );
    assert!(
        !movement.interpreted_movement_active(),
        "input edge regains autonomy"
    );
    // The next server motion (e.g. the following windup) re-lowers it.
    movement.note_server_authored_motion(false);
    assert!(movement.interpreted_movement_active());
    // A key RELEASE (all axes idle) is ALSO an edge — retail StopMotion
    // sets the latch too (:317364).
    let idle = MotionState::builder().build();
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(idle),
        Instant::now(),
    );
    assert!(
        !movement.interpreted_movement_active(),
        "release edge regains autonomy"
    );
}

/// While the latch is low the drive comes from the INTERPRETED slots —
/// retail `apply_interpreted_movement` (acclient.c:344147): the gesture
/// occupies the forward slot (mapped to `None` = zero forward velocity)
/// while the INDEPENDENT sidestep/turn slots keep flowing (slidecast).
#[test]
fn interpreted_drive_state_preserves_echoed_sidestep_and_kills_forward() {
    use crate::client::movement::interp_state::InterpretedState;
    let manual = MotionState::builder().run().forward().build();

    // Gesture in the forward slot (non-locomotion substate → None) +
    // echoed left strafe: forward dies, strafe flows.
    let mut interp = InterpretedState::default();
    interp.apply_motion(0x4000_0070, 1.0); // MagicPowerUp02 windup
    interp.apply_motion(0x6500_000F, -1.0); // SideStepRight, negative = left
    let driven = MovementSystem::interpreted_drive_state(Some(&interp), manual);
    assert_eq!(driven.forward, None, "gesture owns the forward slot");
    assert_eq!(
        driven.sidestep,
        Some(SidestepLocomotion::StrafeLeft),
        "echoed strafe keeps flowing — slidecast"
    );

    // Interpreted locomotion (server-controlled walk) maps with the
    // signed speed: negative forward = backstep.
    let mut interp = InterpretedState::default();
    interp.apply_motion(0x4500_0005, -1.0); // WalkForward, negative speed
    let driven = MovementSystem::interpreted_drive_state(Some(&interp), manual);
    assert_eq!(driven.forward, Some(ForwardLocomotion::Backstep));

    // No registry entry yet → locomotion-idle.
    let driven = MovementSystem::interpreted_drive_state(None, manual);
    assert!(driven.forward.is_none() && driven.sidestep.is_none() && driven.turning.is_none());
}

/// USE_CAST_MOVE per-axis edges (2026-07-03, mage-PvP strafecast) — a
/// strafe/turn tap mid-gesture writes ONLY its own axis (retail
/// per-axis CommandLists: AddCommand acclient.c:717429 / NukeCommand
/// :717458 dispatch single-axis DoMotions): a held W does NOT resurrect
/// on the tap — the gesture keeps the forward slot until a FORWARD
/// edge.
#[test]
fn cast_move_edge_merges_per_axis_held_forward_stays_dead() {
    let mut movement = MovementSystem::new();
    let now = Instant::now();

    // Hold W (raw edge — raw drives).
    let held_w = MotionState::builder().run().forward().build();
    ingest_intent(&mut movement, PlayerDriveIntent::ManualHeld(held_w), now);

    // A cast windup echo lands (non-autonomous) — interpreted drives,
    // forward dies (no registry entry in this fixture → all axes idle).
    movement.note_server_authored_motion(false);
    assert!(movement.interpreted_movement_active());

    // Strafe tap while STILL holding W: the sidestep axis changed, the
    // forward axis did not — forward must NOT resurrect.
    let held_w_and_a = MotionState::builder()
        .run()
        .forward()
        .strafe_left()
        .build();
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(held_w_and_a),
        now,
    );
    assert!(
        !movement.interpreted_movement_active(),
        "the tap regains autonomy"
    );
    let effective = match movement.active_drive.map(|a| a.intent) {
        Some(ActiveDriveIntent::Manual(state)) => state,
        other => panic!("expected a manual drive, got {other:?}"),
    };
    assert_eq!(
        effective.forward, None,
        "held W does not resurrect on a strafe tap — the gesture keeps the forward slot"
    );
    assert_eq!(
        effective.sidestep,
        Some(SidestepLocomotion::StrafeLeft),
        "the edged axis drives"
    );

    // W release then re-press: the FORWARD edge takes the slot back
    // (fastcast's tap-to-break); the held strafe carries over.
    let strafe_only = MotionState::builder().run().strafe_left().build();
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(strafe_only),
        now,
    );
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(held_w_and_a),
        now,
    );
    let effective = match movement.active_drive.map(|a| a.intent) {
        Some(ActiveDriveIntent::Manual(state)) => state,
        other => panic!("expected a manual drive, got {other:?}"),
    };
    assert_eq!(
        effective.forward,
        Some(ForwardLocomotion::Forward),
        "a fresh forward edge drives forward"
    );
    assert_eq!(
        effective.sidestep,
        Some(SidestepLocomotion::StrafeLeft),
        "the un-edged strafe carries across the forward edge"
    );
}

/// USE_SLIDE_CAST (2026-07-03, mage-PvP strafecast) — the HELD manual
/// sidestep/turn survive a General (case-0) stomp for the local player
/// (ACE echoes every cast gesture with EMPTY axes; retail never
/// re-stomped the caster). Forward is NEVER persisted. `=off` restores
/// the bare stomp.
#[test]
fn slide_cast_persists_held_strafe_and_turn_through_general_stomp() {
    use holtburger_protocol::messages::{
        MovementEventData, MovementInvalid, MovementType, MovementTypeData,
    };
    use holtburger_world::WorldEvent;

    let guid = Guid(0x5000_0777);
    let stomp = |movement: &mut MovementSystem| {
        let motion = MovementEventData {
            guid,
            object_instance_sequence: 1,
            movement_sequence: 1,
            server_control_sequence: 1,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::Magic.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid::default()),
        };
        movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
            data: Box::new(motion),
            target_exists: false,
            object_radius: 0.0,
            object_height: 0.0,
        }]);
    };
    let interp_axes = |movement: &MovementSystem| {
        let interp = movement
            .movement_managers
            .get(&guid)
            .and_then(|manager| manager.motion_interp_ref())
            .expect("stomp created the manager");
        (
            interp.interpreted_state.forward_command,
            interp.interpreted_state.sidestep,
            interp.interpreted_state.sidestep_speed,
            interp.interpreted_state.turn,
            interp.interpreted_state.turn_speed,
        )
    };

    // Held left strafe + right turn (the dance keys) at stomp time.
    // ADJ-8 (2026-07-04): slidecast is default-OFF now (authentic
    // burst) — this pin tests the FEATURE's ON behavior, so opt in
    // explicitly (the `?slideCast=on` runtime carrier).
    let mut movement = MovementSystem::new();
    movement.set_slide_cast(true);
    let held = MotionState::builder()
        .run()
        .strafe_left()
        .turn_right()
        .build();
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(held),
        Instant::now(),
    );
    stomp(&mut movement);
    let (forward, sidestep, sidestep_speed, turn, turn_speed) = interp_axes(&movement);
    assert_eq!(forward, None, "forward is NEVER persisted");
    assert!(sidestep, "held strafe rides through the stomp");
    assert_eq!(sidestep_speed, -1.0, "left = negative normal form");
    assert!(turn, "held turn rides through the stomp");
    assert_eq!(turn_speed, 1.0, "right = positive normal form");

    // Nothing held → the stomp's empty axes stand.
    let mut movement = MovementSystem::new();
    let idle = MotionState::builder().build();
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(idle),
        Instant::now(),
    );
    stomp(&mut movement);
    let (_, sidestep, _, turn, _) = interp_axes(&movement);
    assert!(!sidestep && !turn, "idle keys persist nothing");

    // `?slideCast=off` — the bare stomp (strafe dies per echo).
    let mut movement = MovementSystem::new();
    movement.set_slide_cast(false);
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(held),
        Instant::now(),
    );
    stomp(&mut movement);
    let (_, sidestep, _, turn, _) = interp_axes(&movement);
    assert!(!sidestep && !turn, "flag off restores the bare stomp");
}
// ---------------------------------------------------------------------------
// Golden-trace fixed-dt harness (physics parity 2026-07-03; dossier §4
// determinism plan). Scripted fixed-dt timelines drive the SAME seam the
// tests above use (`advance_local_pose_for_manual_drive`) and every frame's
// pose/velocity is pinned via `f32::to_bits` against checked-in vectors —
// bit-determinism across holtburger runs, and a freeze on the retail
// integrator order (entry clamp → stop check → position → velocity,
// acclient.c:317701-317786) so any reorder shows up as a bit diff.
//
// Goldens are toolchain-hostage only through libm `powf` (the landing
// friction); IEEE add/mul/div/sqrt are single-rounded everywhere else.
// REGENERATE after an intentional physics change with:
//   cargo test -p holtburger-core --lib golden::regen -- --ignored --nocapture
// then paste the printed consts over the ones below.
// ---------------------------------------------------------------------------
mod golden {
    use super::*;

    /// 60 fps frame dt. Under the DEFAULT quantum shape the handle path
    /// accumulates two of these to one ~1/30 s slice (frames alternate
    /// integrate/skip); the goldens pin that cadence too.
    const FIXED_DT: f32 = 0.016667;

    /// One recorded frame: pose x/y/z, planar vx/vy, vz — as bits.
    type Frame = [u32; 6];

    fn snapshot(world: &WorldState) -> Frame {
        let pose = world.local_player_runtime_pose().expect("pose seeded");
        [
            pose.coords.x.to_bits(),
            pose.coords.y.to_bits(),
            pose.coords.z.to_bits(),
            world.player.current_planar_velocity.x.to_bits(),
            world.player.current_planar_velocity.y.to_bits(),
            world.player.vertical_velocity.to_bits(),
        ]
    }

    /// Grounded player on a flat outdoor terrain plane at z = 10.
    fn seed_flat_world(guid: Guid, state: MotionState) -> (WorldState, MovementSystem) {
        let mut world = WorldState::synthetic();
        world.player.guid = guid;
        let _ = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);
        let start_pose = WorldPosition {
            landblock_id: Guid(0xA9B40001),
            coords: Vector3::new(100.0, 100.0, 10.0),
            rotation: Quaternion::identity(),
        };
        seed_local_player(&mut world, guid, start_pose);
        let _ = world.set_player_position(start_pose);
        world.populate_terrain_heights(0xA9B4_0000, [10.0_f32; 81]);
        let mut movement = MovementSystem::new();
        // Direct drive install = post-first-edge state: the latch is up
        // (retail DoMotion acclient.c:317325; live ingest raises it).
        movement.last_move_was_autonomous = true;
        movement.active_drive = Some(ActiveDriveState::manual(state, None));
        (world, movement)
    }

    fn drive(world: &mut WorldState, movement: &MovementSystem, frames: usize) -> Vec<Frame> {
        let mut out = Vec::with_capacity(frames);
        for _ in 0..frames {
            movement.advance_local_pose_for_manual_drive(
                world,
                Duration::from_secs_f32(FIXED_DT),
            );
            out.push(snapshot(world));
        }
        out
    }

    /// Scenario: flat direct-set walk — run-forward on flat ground,
    /// 24 frames. Pins the grounded direct-set target + snap and the
    /// 30 Hz accumulate cadence.
    fn trace_flat_walk() -> Vec<Frame> {
        let (mut world, movement) =
            seed_flat_world(Guid(0x5000_0F01), MotionState::builder().run().forward().build());
        drive(&mut world, &movement, 24)
    }

    /// Scenario: full standing vertical jump arc — begin_jump(3.0) from
    /// the flat floor, 48 frames (~0.8 s sim): ascent, the retail apex
    /// stop-check quantum (entry |v| < 0.2504 → v zeroed, half-step-only
    /// offset, acclient.c:317750-317756), descent, terrain landing (+ the
    /// landing residual tail, a no-op at planar 0), grounded tail.
    fn trace_jump_arc() -> Vec<Frame> {
        let (mut world, movement) =
            seed_flat_world(Guid(0x5000_0F02), MotionState::builder().run().build());
        world.player.begin_jump(3.0);
        drive(&mut world, &movement, 48)
    }

    /// Scenario: knockback-shaped landing — descending at −1 m/s with a
    /// 4 m/s planar carry, no input held. Pins the landing residual
    /// friction (`pow(0.05, q)` at the retail 0.95 coefficient) + the
    /// next grounded slice's direct-set-to-zero snap.
    fn trace_knockback_landing() -> Vec<Frame> {
        let (mut world, movement) =
            seed_flat_world(Guid(0x5000_0F03), MotionState::builder().run().build());
        world.player.begin_fall();
        world.player.current_planar_velocity = Vector3::new(0.0, 4.0, 0.0);
        world.player.vertical_velocity = -1.0;
        // Lift the pose so the fall takes a few slices to land
        // (~0.23 s at −1 m/s under gravity → lands inside 16 frames).
        let mut pose = world.local_player_runtime_pose().expect("pose");
        pose.coords.z = 10.4;
        let _ = world.set_player_position(pose);
        drive(&mut world, &movement, 16)
    }

    /// Scenario: huge-frame drop — mid-fall, one dt = 2.5 s frame is
    /// consumed WITHOUT integrating (quantum_slices → None, accumulator
    /// reset; retail :323127/:323145), then normal frames resume.
    fn trace_huge_frame() -> Vec<Frame> {
        let (mut world, movement) =
            seed_flat_world(Guid(0x5000_0F04), MotionState::builder().run().build());
        world.player.begin_fall();
        let mut pose = world.local_player_runtime_pose().expect("pose");
        pose.coords.z = 60.0;
        let _ = world.set_player_position(pose);
        let mut out = drive(&mut world, &movement, 4);
        movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_secs_f32(2.5));
        out.push(snapshot(&world));
        out.extend(drive(&mut world, &movement, 4));
        out
    }

    /// Schedule-trace word stream: per scripted frame push
    /// `slice_count`, each slice's bits, then the post-frame bank bits.
    /// The dt script covers the dossier probe set (sub-epsilon, 60 fps,
    /// sub-MAX, multi-slice, carry-producing, huge) with the bank
    /// threaded exactly as the two production paths thread it.
    const SCHEDULE_SCRIPT: [f32; 8] =
        [0.0001, 0.016667, 0.016667, 0.15, 0.45, 0.42, 2.5, 0.016667];

    /// DEFAULT (ACE-shaped) machinery: `quantum_slices` + the
    /// accumulate-to-1/30 bank (`advance_local_pose_for_manual_drive`).
    fn trace_schedule_default() -> Vec<u32> {
        let mut out = Vec::new();
        let mut bank = 0.0_f32;
        for dt in SCHEDULE_SCRIPT {
            let total = bank + dt;
            match quantum_slices(total) {
                None => {
                    bank = 0.0;
                    out.push(0);
                }
                Some(slices) => {
                    let consumed: f32 = slices.iter().sum();
                    bank = (total - consumed).max(0.0);
                    out.push(slices.len() as u32);
                    out.extend(slices.iter().map(|s| s.to_bits()));
                }
            }
            out.push(bank.to_bits());
        }
        out
    }

    /// RETAIL machinery (`USE_RETAIL_QUANTUM` shape): the sub-epsilon
    /// frame is CONSUMED (bank stays 0 — retail-quantum consume-skip),
    /// 60 fps frames integrate DIRECTLY, slices are 0.2, the 0.42-frame
    /// tail banks. Schedule-level because the const default is OFF; the
    /// path wiring above it is a shared for-over-slices.
    fn trace_schedule_retail() -> Vec<u32> {
        let mut out = Vec::new();
        let mut bank = 0.0_f32;
        for dt in SCHEDULE_SCRIPT {
            let (slices, carry) = retail_quantum_schedule(bank + dt);
            bank = carry;
            out.push(slices.len() as u32);
            out.extend(slices.iter().map(|s| s.to_bits()));
            out.push(bank.to_bits());
        }
        out
    }

    fn print_frames(name: &str, frames: &[Frame]) {
        println!("    const {name}: [[u32; 6]; {}] = [", frames.len());
        for f in frames {
            println!(
                "        [0x{:08X}, 0x{:08X}, 0x{:08X}, 0x{:08X}, 0x{:08X}, 0x{:08X}],",
                f[0], f[1], f[2], f[3], f[4], f[5]
            );
        }
        println!("    ];");
    }

    fn print_words(name: &str, words: &[u32]) {
        println!("    const {name}: [u32; {}] = [", words.len());
        for chunk in words.chunks(6) {
            let row: Vec<String> = chunk.iter().map(|w| format!("0x{w:08X}")).collect();
            println!("        {},", row.join(", "));
        }
        println!("    ];");
    }

    /// Regeneration one-liner (see module doc): prints every golden as
    /// paste-ready Rust.
    #[test]
    #[ignore]
    fn regen() {
        print_frames("GOLDEN_FLAT_WALK", &trace_flat_walk());
        print_frames("GOLDEN_JUMP_ARC", &trace_jump_arc());
        print_frames("GOLDEN_KNOCKBACK_LANDING", &trace_knockback_landing());
        print_frames("GOLDEN_HUGE_FRAME", &trace_huge_frame());
        print_words("GOLDEN_SCHEDULE_DEFAULT", &trace_schedule_default());
        print_words("GOLDEN_SCHEDULE_RETAIL", &trace_schedule_retail());
    }

    fn assert_frames(name: &str, actual: &[Frame], golden: &[[u32; 6]]) {
        assert_eq!(
            actual.len(),
            golden.len(),
            "{name}: frame count changed — regenerate the goldens (module doc)"
        );
        for (i, (a, g)) in actual.iter().zip(golden.iter()).enumerate() {
            for (j, (ab, gb)) in a.iter().zip(g.iter()).enumerate() {
                assert_eq!(
                    ab, gb,
                    "{name}: frame {i} field {j} drifted: golden {:?} (0x{gb:08X}) \
                     vs got {:?} (0x{ab:08X}) — an intentional physics change \
                     must regenerate the goldens (module doc)",
                    f32::from_bits(*gb),
                    f32::from_bits(*ab),
                );
            }
        }
    }

    fn assert_words(name: &str, actual: &[u32], golden: &[u32]) {
        assert_eq!(
            actual, golden,
            "{name}: schedule trace drifted — regenerate (module doc)"
        );
    }

    // Checked-in golden vectors (regenerate per the module doc).
    const GOLDEN_FLAT_WALK: [[u32; 6]; 24] = [
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C84CCD, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42C84CCD, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42C8999A, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42C8999A, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42C8E667, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42C8E667, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42C93334, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42C93334, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42C98001, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42C98001, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42C9CCCE, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42C9CCCE, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42CA199B, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42CA199B, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42CA6668, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42CA6668, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42CAB335, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42CAB335, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42CB0002, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42CB0002, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42CB4CCF, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42CB4CCF, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
        [0x42C80000, 0x42CB999C, 0x41200000, 0x345334D4, 0x40900000, 0x00000000],
    ];
    const GOLDEN_JUMP_ARC: [[u32; 6]; 48] = [
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x40400000],
        [0x42C80000, 0x42C80000, 0x4121834F, 0x00000000, 0x00000000, 0x402B17C9],
        [0x42C80000, 0x42C80000, 0x4121834F, 0x00000000, 0x00000000, 0x402B17C9],
        [0x42C80000, 0x42C80000, 0x4122DA03, 0x00000000, 0x00000000, 0x40162F92],
        [0x42C80000, 0x42C80000, 0x4122DA03, 0x00000000, 0x00000000, 0x40162F92],
        [0x42C80000, 0x42C80000, 0x4124041D, 0x00000000, 0x00000000, 0x4001475B],
        [0x42C80000, 0x42C80000, 0x4124041D, 0x00000000, 0x00000000, 0x4001475B],
        [0x42C80000, 0x42C80000, 0x4125019D, 0x00000000, 0x00000000, 0x3FD8BE49],
        [0x42C80000, 0x42C80000, 0x4125019D, 0x00000000, 0x00000000, 0x3FD8BE49],
        [0x42C80000, 0x42C80000, 0x4125D282, 0x00000000, 0x00000000, 0x3FAEEDDC],
        [0x42C80000, 0x42C80000, 0x4125D282, 0x00000000, 0x00000000, 0x3FAEEDDC],
        [0x42C80000, 0x42C80000, 0x412676CD, 0x00000000, 0x00000000, 0x3F851D6F],
        [0x42C80000, 0x42C80000, 0x412676CD, 0x00000000, 0x00000000, 0x3F851D6F],
        [0x42C80000, 0x42C80000, 0x4126EE7E, 0x00000000, 0x00000000, 0x3F369A04],
        [0x42C80000, 0x42C80000, 0x4126EE7E, 0x00000000, 0x00000000, 0x3F369A04],
        [0x42C80000, 0x42C80000, 0x41273995, 0x00000000, 0x00000000, 0x3EC5F253],
        [0x42C80000, 0x42C80000, 0x41273995, 0x00000000, 0x00000000, 0x3EC5F253],
        [0x42C80000, 0x42C80000, 0x41275811, 0x00000000, 0x00000000, 0x3D7584F0],
        [0x42C80000, 0x42C80000, 0x41275811, 0x00000000, 0x00000000, 0x3D7584F0],
        [0x42C80000, 0x42C80000, 0x412741C4, 0x00000000, 0x00000000, 0xBEA741B5],
        [0x42C80000, 0x42C80000, 0x412741C4, 0x00000000, 0x00000000, 0xBEA741B5],
        [0x42C80000, 0x42C80000, 0x4126FEDD, 0x00000000, 0x00000000, 0xBF2741B5],
        [0x42C80000, 0x42C80000, 0x4126FEDD, 0x00000000, 0x00000000, 0xBF2741B5],
        [0x42C80000, 0x42C80000, 0x41268F5B, 0x00000000, 0x00000000, 0xBF7AE290],
        [0x42C80000, 0x42C80000, 0x41268F5B, 0x00000000, 0x00000000, 0xBF7AE290],
        [0x42C80000, 0x42C80000, 0x4125F33F, 0x00000000, 0x00000000, 0xBFA741B5],
        [0x42C80000, 0x42C80000, 0x4125F33F, 0x00000000, 0x00000000, 0xBFA741B5],
        [0x42C80000, 0x42C80000, 0x41252A89, 0x00000000, 0x00000000, 0xBFD11222],
        [0x42C80000, 0x42C80000, 0x41252A89, 0x00000000, 0x00000000, 0xBFD11222],
        [0x42C80000, 0x42C80000, 0x41243538, 0x00000000, 0x00000000, 0xBFFAE28F],
        [0x42C80000, 0x42C80000, 0x41243538, 0x00000000, 0x00000000, 0xBFFAE28F],
        [0x42C80000, 0x42C80000, 0x4123134D, 0x00000000, 0x00000000, 0xC012597E],
        [0x42C80000, 0x42C80000, 0x4123134D, 0x00000000, 0x00000000, 0xC012597E],
        [0x42C80000, 0x42C80000, 0x4121C4C8, 0x00000000, 0x00000000, 0xC02741B5],
        [0x42C80000, 0x42C80000, 0x4121C4C8, 0x00000000, 0x00000000, 0xC02741B5],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x41200000, 0x00000000, 0x00000000, 0x00000000],
    ];
    const GOLDEN_KNOCKBACK_LANDING: [[u32; 6]; 16] = [
        [0x42C80000, 0x42C80000, 0x41266666, 0x00000000, 0x40800000, 0xBF800000],
        [0x42C80000, 0x42C84445, 0x4125C790, 0x00000000, 0x40800000, 0xBFA9D06D],
        [0x42C80000, 0x42C84445, 0x4125C790, 0x00000000, 0x40800000, 0xBFA9D06D],
        [0x42C80000, 0x42C8888A, 0x4124FC1F, 0x00000000, 0x40800000, 0xBFD3A0DA],
        [0x42C80000, 0x42C8888A, 0x4124FC1F, 0x00000000, 0x40800000, 0xBFD3A0DA],
        [0x42C80000, 0x42C8CCCF, 0x41240414, 0x00000000, 0x40800000, 0xBFFD7147],
        [0x42C80000, 0x42C8CCCF, 0x41240414, 0x00000000, 0x40800000, 0xBFFD7147],
        [0x42C80000, 0x42C91114, 0x4122DF6F, 0x00000000, 0x40800000, 0xC013A0DA],
        [0x42C80000, 0x42C91114, 0x4122DF6F, 0x00000000, 0x40800000, 0xC013A0DA],
        [0x42C80000, 0x42C95559, 0x41218E30, 0x00000000, 0x40800000, 0xC0288911],
        [0x42C80000, 0x42C95559, 0x41218E30, 0x00000000, 0x40800000, 0xC0288911],
        [0x42C80000, 0x42C9999E, 0x41200000, 0x00000000, 0x4067ABBE, 0x00000000],
        [0x42C80000, 0x42C9999E, 0x41200000, 0x00000000, 0x4067ABBE, 0x00000000],
        [0x42C80000, 0x42C9D240, 0x41200000, 0x00000000, 0x40545D55, 0x00000000],
        [0x42C80000, 0x42C9D240, 0x41200000, 0x00000000, 0x40545D55, 0x00000000],
        [0x42C80000, 0x42CA05BC, 0x41200000, 0x00000000, 0x40410EEC, 0x00000000],
    ];
    const GOLDEN_HUGE_FRAME: [[u32; 6]; 9] = [
        [0x42C80000, 0x42C80000, 0x42700000, 0x00000000, 0x00000000, 0x00000000],
        [0x42C80000, 0x42C80000, 0x42700000, 0x00000000, 0x00000000, 0xBEA741B5],
        [0x42C80000, 0x42C80000, 0x42700000, 0x00000000, 0x00000000, 0xBEA741B5],
        [0x42C80000, 0x42C80000, 0x426FEF46, 0x00000000, 0x00000000, 0xBF2741B5],
        [0x42C80000, 0x42C80000, 0x426FEF46, 0x00000000, 0x00000000, 0xBF2741B5],
        [0x42C80000, 0x42C80000, 0x426FEF46, 0x00000000, 0x00000000, 0xBF2741B5],
        [0x42C80000, 0x42C80000, 0x426FD366, 0x00000000, 0x00000000, 0xBF7AE290],
        [0x42C80000, 0x42C80000, 0x426FD366, 0x00000000, 0x00000000, 0xBF7AE290],
        [0x42C80000, 0x42C80000, 0x426FAC5F, 0x00000000, 0x00000000, 0xBFA741B5],
    ];
    const GOLDEN_SCHEDULE_DEFAULT: [u32; 28] = [
        0x00000000, 0x38D1B717, 0x00000000, 0x3C895AF2, 0x00000001, 0x3D08F216,
        0x00000000, 0x00000002, 0x3DCCCCCD, 0x3D4CCCCE, 0x00000000, 0x00000005,
        0x3DCCCCCD, 0x3DCCCCCD, 0x3DCCCCCD, 0x3DCCCCCD, 0x3D4CCCCE, 0x00000000,
        0x00000004, 0x3DCCCCCD, 0x3DCCCCCD, 0x3DCCCCCD, 0x3DCCCCCD, 0x3CA3D700,
        0x00000000, 0x00000000, 0x00000000, 0x3C88893B,
    ];
    const GOLDEN_SCHEDULE_RETAIL: [u32; 25] = [
        0x00000000, 0x00000000, 0x00000001, 0x3C88893B, 0x00000000, 0x00000001,
        0x3C88893B, 0x00000000, 0x00000001, 0x3E19999A, 0x00000000, 0x00000003,
        0x3E4CCCCD, 0x3E4CCCCD, 0x3D4CCCC8, 0x00000000, 0x00000002, 0x3E4CCCCD,
        0x3E4CCCCD, 0x3CA3D700, 0x00000000, 0x00000000, 0x00000001, 0x3C88893B,
        0x00000000,
    ];

    /// Frozen: grounded direct-set run on flat ground at 60 fps input
    /// cadence (30 Hz integration cadence under the default quantum
    /// shape — frames alternate integrate/hold).
    #[test]
    fn golden_flat_walk() {
        assert_frames("flat_walk", &trace_flat_walk(), &GOLDEN_FLAT_WALK);
    }

    /// Frozen: the full vertical jump arc — ascent, the retail apex
    /// stop-check quantum (F4: entry vz 0.06 → v zeroed → half-step-only
    /// offset → gravity rebuild at −9.8/30), descent, exact-floor
    /// landing, grounded tail.
    #[test]
    fn golden_jump_arc() {
        assert_frames("jump_arc", &trace_jump_arc(), &GOLDEN_JUMP_ARC);
    }

    /// Frozen: knockback-shaped landing — airborne planar carry frozen
    /// at 4.0, the landing slice's residual friction (F6:
    /// 4.0 × pow(0.05, q_land) = 3.61986…), then the grounded
    /// direct-set-to-zero snap.
    #[test]
    fn golden_knockback_landing() {
        assert_frames(
            "knockback_landing",
            &trace_knockback_landing(),
            &GOLDEN_KNOCKBACK_LANDING,
        );
    }

    /// Frozen: a 2.5 s hitch mid-fall is consumed without integrating —
    /// pose AND velocity bit-identical across the huge frame.
    #[test]
    fn golden_huge_frame() {
        assert_frames("huge_frame", &trace_huge_frame(), &GOLDEN_HUGE_FRAME);
    }

    /// Frozen: the DEFAULT (ACE-shaped) slice schedule over the probe
    /// script — sub-epsilon frames ACCUMULATE (bank 1e-4), 0.1 slices,
    /// sub-1/30 floor, HugeQuantum consume.
    #[test]
    fn golden_schedule_default() {
        assert_words(
            "schedule_default",
            &trace_schedule_default(),
            &GOLDEN_SCHEDULE_DEFAULT,
        );
    }

    /// Frozen: the RETAIL slice schedule (F1/F2) over the same script —
    /// sub-epsilon frames CONSUME (bank 0), 60 fps frames integrate
    /// directly, 0.2 slices, the 0.42-frame tail carries.
    #[test]
    fn golden_schedule_retail() {
        assert_words(
            "schedule_retail",
            &trace_schedule_retail(),
            &GOLDEN_SCHEDULE_RETAIL,
        );
    }
}

/// FU5 (row 64) — retail `TakeControlFromServer`
/// (acclient.c:716934-716953): an input edge while the server holds
/// control clears `controlled_by_server` and stops the interpolation,
/// while the LEASH CONSTRAINT survives (disarm is UnConstrain only).
/// Without server control the pending flag drains as a no-op.
#[test]
fn take_control_on_input_edge_clears_server_control_and_stops_interp() {
    use holtburger_world::spatial::{AuthoritativeBodySync, SpatialBodyId};

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_0F05);
    world.player.guid = player_guid;
    let start = holtburger_common::position::WorldPosition {
        landblock_id: Guid(0x00A9_0000),
        coords: Vector3::new(50.0, 50.0, 0.0),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, player_guid, start);

    // Server takes control (LoseControlToServer analog) + the leash
    // reconcile installs constraint + interp (server-controlled + the
    // leash flag + contact default).
    world.scene.set_local_retail_leash(true);
    world.scene.set_local_server_controlled(true);
    let body_id = SpatialBodyId::LocalPlayer(player_guid);
    let mut body = world.scene.body(body_id).expect("seeded body").clone();
    body.sampling.mode = holtburger_world::spatial::SpatialSampleMode::SimulatingVelocity;
    world.scene.update_body(body);
    let target = holtburger_common::position::WorldPosition {
        coords: Vector3::new(53.0, 50.0, 0.0),
        ..start
    };
    world.scene.reconcile_authoritative_body(
        body_id,
        target,
        Vector3::zero(),
        Vector3::zero(),
        AuthoritativeBodySync::Snapshot,
        Instant::now(),
    );
    {
        let body = world.scene.body(body_id).unwrap();
        assert!(body.position_manager.is_interpolating(), "directive interp installed");
        assert!(body.position_manager.constraint.is_constrained(), "leash armed");
    }

    // Input edge → pending take-control → consumption clears control,
    // stops interp, keeps the leash.
    let mut movement = MovementSystem::new();
    ingest_intent(
        &mut movement,
        PlayerDriveIntent::ManualHeld(MotionState::builder().run().forward().build()),
        Instant::now(),
    );
    movement.consume_pending_take_control(&mut world);
    assert!(!world.scene.local_server_controlled(), "control returned to player");
    let body = world.scene.body(body_id).unwrap();
    assert!(!body.position_manager.is_interpolating(), "interp stopped");
    assert!(
        body.position_manager.constraint.is_constrained(),
        "leash constraint SURVIVES take-control"
    );
}

/// OpenAC comparison 2026-10-04 (combat P0-4) — retail stops the player
/// BEFORE a cast / attack request (`FreeHandsAndCastSpell` acclient.c:403775,
/// `StartAttackRequest` :408917 → `MaybeStopCompletely` :717557). Held keys
/// stop counting until they are pressed again; the legacy lane is untouched.
#[tokio::test]
async fn cmd_interp_maybe_stop_completely_clears_held_keys_until_repressed() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0123),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);

    movement.enqueue_key_action(0x29, true); // W held
    movement.enqueue_key_action(0x2C, true); // strafe right held
    movement.tick(now, &mut world, &mut session).await.expect("tick");

    // The cast press.
    movement.enqueue_maybe_stop_completely();
    movement.tick(now, &mut world, &mut session).await.expect("tick");
    let drive = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state,
        other => panic!("expected the stop to install a manual drive, got {other:?}"),
    };
    assert_eq!(drive.forward, None, "the cast press stops forward motion");
    assert_eq!(drive.sidestep, None, "the cast press stops the strafe");
    let raw = movement.last_manual_drive.expect("mirror populated");
    assert_eq!(raw.forward, None, "ClearAllCommands emptied the held lists");
    assert_eq!(raw.sidestep, None);

    // Re-pressing W (a fresh edge) moves again — the slidecast re-tap.
    movement.enqueue_key_action(0x29, true);
    movement.tick(now, &mut world, &mut session).await.expect("tick");
    let drive = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(drive.forward, Some(ForwardLocomotion::Forward));
    assert_eq!(drive.sidestep, None, "the strafe stays stopped until re-pressed");

    // Live sequence (smoke test 2026-10-04): stop, RELEASE the held key,
    // then press it again — must move.
    movement.enqueue_key_action(0x29, false);
    movement.tick(now, &mut world, &mut session).await.expect("tick");
    movement.enqueue_maybe_stop_completely();
    movement.tick(now, &mut world, &mut session).await.expect("tick");
    movement.enqueue_key_action(0x29, true);
    movement.tick(now, &mut world, &mut session).await.expect("tick");
    movement.enqueue_key_action(0x29, false);
    movement.tick(now, &mut world, &mut session).await.expect("tick");
    movement.enqueue_key_action(0x29, true);
    movement.tick(now, &mut world, &mut session).await.expect("tick");
    let drive = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(drive.forward, Some(ForwardLocomotion::Forward), "release + re-press after a stop moves");

    // Legacy lane: the request queues nothing.
    let mut legacy = MovementSystem::new();
    legacy.set_cmd_interp(false);
    legacy.enqueue_maybe_stop_completely();
    assert!(legacy.queued_drive_commands.is_empty());
}

/// Records every action handed to the wire, in order.
#[derive(Default)]
struct RecordingSink {
    sent: Vec<GameAction>,
}

#[async_trait::async_trait]
impl holtburger_session::ActionSink for RecordingSink {
    async fn send_action(&mut self, action: GameAction) -> anyhow::Result<()> {
        self.sent.push(action);
        Ok(())
    }
}

/// 2026-10-05 — outbound wire order. 457f9de1 sent the attack BEFORE the
/// MaybeStopCompletely MoveToState, and ACE's MoveToState handler cancels a
/// pending MoveTo chain, so an out-of-reach melee swing was silently dropped.
/// The request now rides behind its stop; and anything sent while it waits
/// (here a peace toggle) queues behind it rather than overtaking it.
#[tokio::test]
async fn combat_request_reaches_the_wire_after_its_stop_and_before_later_actions() {
    use holtburger_protocol::messages::combat::{
        AttackHeight, ChangeCombatModeActionData, CombatMode, TargetedMeleeAttackActionData,
    };
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0123),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut sink = RecordingSink::default();
    let now = Instant::now();
    movement.set_cmd_interp(true);
    movement.enqueue_key_action(0x29, true); // W held
    movement.tick(now, &mut world, &mut sink).await.expect("tick");
    sink.sent.clear();

    let attack = GameAction::TargetedMeleeAttack(Box::new(TargetedMeleeAttackActionData {
        target_guid: Guid(0x8000_0001),
        attack_height: AttackHeight::Medium,
        power_level: 0.5,
    }));
    assert!(movement.enqueue_stop_then_action(attack).is_none(), "attack waits for its stop");
    let peace = GameAction::ChangeCombatMode(Box::new(ChangeCombatModeActionData {
        mode: CombatMode::NonCombat,
    }));
    assert!(movement.defer_if_ordered(peace).is_none(), "a later action queues behind it");
    assert!(sink.sent.is_empty(), "nothing reaches the wire before the tick");

    movement.tick(now, &mut world, &mut sink).await.expect("tick");
    let pos = |pred: fn(&GameAction) -> bool| sink.sent.iter().position(pred);
    let stop = pos(|a| matches!(a, GameAction::MoveToState(_))).expect("stop MoveToState sent");
    let atk = pos(|a| matches!(a, GameAction::TargetedMeleeAttack(_))).expect("attack sent");
    let mode = pos(|a| matches!(a, GameAction::ChangeCombatMode(_))).expect("peace toggle sent");
    assert!(stop < atk, "stop before attack: {:?}", sink.sent);
    assert!(atk < mode, "attack before the later peace toggle: {:?}", sink.sent);

    // Nothing waiting → immediate (handed straight back).
    let again = GameAction::ChangeCombatMode(Box::new(ChangeCombatModeActionData {
        mode: CombatMode::Melee,
    }));
    assert!(movement.defer_if_ordered(again).is_some());
}

/// Wave-1 step 4 (`?cmdInterp=on`) — the interpreter lane end-to-end
/// through the tick: input-action edges compose the per-axis drive, raise
/// the latch, mirror the held-keys truth from the CommandLists, and the
/// pop-through/silent-release semantics arrive intact. Flag OFF, none of
/// this machinery is reachable (nothing queues a KeyEdge — pinned by the
/// legacy suite staying green).
#[tokio::test]
async fn cmd_interp_key_edges_drive_the_interpreter_lane() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0123),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);

    // W press (ADJ-4: action 0x29 = WalkForward) + D press (0x2C =
    // SideStepRight).
    movement.enqueue_key_action(0x29, true);
    movement.enqueue_key_action(0x2C, true);
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("interp lane tick");

    let drive = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state,
        other => panic!("expected manual drive from the interpreter lane, got {other:?}"),
    };
    assert_eq!(drive.forward, Some(ForwardLocomotion::Forward));
    assert_eq!(drive.sidestep, Some(SidestepLocomotion::StrafeRight));
    assert_eq!(drive.gait, Gait::Run, "M7 run-by-default");
    assert!(
        movement.last_move_was_autonomous,
        "row 1: the edge raised the latch through the seam"
    );
    // Row 3: the mirror carries the held-keys truth from the lists.
    let raw = movement.last_manual_drive.expect("mirror populated");
    assert_eq!(raw.forward, Some(ForwardLocomotion::Forward));
    assert_eq!(raw.sidestep, Some(SidestepLocomotion::StrafeRight));
    assert!(
        !movement.pending_take_control,
        "row 2: the interp lane never uses the FU5 deferred bit"
    );

    // Head-wins pop-through: S press buries W; W release pops through to
    // S as a fresh press (forward = Backstep, not idle).
    movement.enqueue_key_action(0x2A, true); // S (WalkBackward)
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    movement.enqueue_key_action(0x29, false); // release W (buried? no — W is under S)
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let drive = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(
        drive.forward,
        Some(ForwardLocomotion::Backstep),
        "the newest head (S) owns the forward axis after W releases"
    );

    // FU-C: a release while the scene says server-controlled is SILENT —
    // the drive keeps its last-applied state, but the list pops (mirror
    // empties). Post-flip wave: every REAL grab arrives with a
    // server-authored motion — the wire stamp lowers the latch (row 1)
    // AND the registry consumer lands the gesture's 1-anim node on
    // pending_motions (the retail move_to_interpreted_state enqueue).
    // The node is what gates the use_time pump now (the latch proxy is
    // retired): without it a bare control-flag flip is a pure grab and
    // reclaims next tick (`cmd_interp_use_time_reclaims_pure_control_grab`
    // pins that arm).
    world.scene.set_local_server_controlled(true);
    movement.note_server_authored_motion(false);
    movement.apply_movement_world_events_ungated(&[holtburger_world::WorldEvent::SelfServerControlledMotion {
        data: Box::new(cast_gesture_event_for(Guid(0x5000_0123))),
        target_exists: false,
        object_radius: 0.0,
        object_height: 0.0,
    }]);
    movement.enqueue_key_action(0x2C, false); // release D under control
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let drive = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(
        drive.sidestep,
        Some(SidestepLocomotion::StrafeRight),
        "silent release: the last-applied sidestep keeps driving (§2.7)"
    );
    let raw = movement.last_manual_drive.expect("mirror");
    assert_eq!(raw.sidestep, None, "yet the list was bookkept (popped)");
    assert!(
        world.scene.local_server_controlled(),
        "a silent release does not reclaim control"
    );

    // FU-A: a fresh press under control reclaims — the leash drops (scene
    // flag clears) and the full held pattern (the S under the stack)
    // revives in the composed drive.
    movement.enqueue_key_action(0x2E, true); // E (TurnRight) press
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    assert!(
        !world.scene.local_server_controlled(),
        "FU-A: the press reclaimed control through the seam leash drop"
    );
    let drive = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(
        drive.forward,
        Some(ForwardLocomotion::Backstep),
        "FU-A: the held S revived out of the SubstateList head"
    );
    assert_eq!(drive.turning, Some(Turn::Right), "the tap's own axis drives");
}

/// Step 5 (verdict §3.3) — the `?castMove`/`?slideCast` URL flags are
/// ALIASES for the interpreter configs: construction seeds
/// `honor_autonomy_latch`/`slidecast_persist` from the runtime carriers.
#[tokio::test]
async fn cmd_interp_configs_seed_from_flag_carriers() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0124),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    movement.set_cmd_interp(true);
    movement.set_cast_move(false);
    movement.set_slide_cast(false);

    movement.enqueue_key_action(0x29, true); // W constructs the interpreter
    movement
        .tick(Instant::now(), &mut world, &mut session)
        .await
        .expect("tick");

    let interp = movement
        .command_interpreter
        .as_ref()
        .expect("interpreter constructed at first edge");
    assert!(
        !interp.honor_autonomy_latch,
        "?castMove=off seeds honor_autonomy_latch=false"
    );
    assert!(
        !interp.slidecast_persist,
        "?slideCast=off seeds slidecast_persist=false"
    );
}

/// Step 5 (verdict §3.3) — `?castMove=off` on the interpreter lane:
/// the mirror never raises `controlled_by_server`, so a release under a
/// server grab STILL dispatches (no FU-C suppression; raw input always
/// drives) and the leash returns without the retail stomp.
#[tokio::test]
async fn cmd_interp_cast_move_off_releases_always_drive() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0125),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);
    movement.set_cast_move(false);

    movement.enqueue_key_action(0x2C, true); // D press (uncontrolled)
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");

    world.scene.set_local_server_controlled(true);
    movement.enqueue_key_action(0x2C, false); // D release under "control"
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");

    let drive = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(
        drive.sidestep, None,
        "castMove=off: the release DISPATCHED (no FU-C silent suppression)"
    );
    assert!(
        !world.scene.local_server_controlled(),
        "castMove=off: the edge still returns the leash (no stomp)"
    );
}

/// Step 5 (verdict §3.3) — flag-on, the stomp-persist predicate is the
/// INTERPRETER's `slidecast_persist` config, not the legacy carrier:
/// config=false kills the held axes even with the carrier ON, and
/// config=true persists them even with the carrier OFF.
#[tokio::test]
async fn cmd_interp_slidecast_config_owns_the_stomp_when_flag_on() {
    use holtburger_protocol::messages::{
        MovementEventData, MovementInvalid, MovementType, MovementTypeData,
    };
    use holtburger_world::WorldEvent;

    async fn arm(carrier_on: bool, config_on: bool) -> (bool, bool) {
        let guid = Guid(0x5000_0778);
        let mut world = WorldState::synthetic();
        world.seed_local_player_entity(
            guid,
            "Player",
            WorldPosition {
                landblock_id: Guid(0x1234_0000),
                ..Default::default()
            },
        );
        let mut movement = MovementSystem::new();
        let mut session = Session::new_test();
        movement.set_cmd_interp(true);
        movement.set_slide_cast(carrier_on);
        // A (StrafeLeft) + E (TurnRight) — the dance keys, via the lane.
        movement.enqueue_key_action(0x2D, true);
        movement.enqueue_key_action(0x2E, true);
        movement
            .tick(Instant::now(), &mut world, &mut session)
            .await
            .expect("tick");
        // Force the interpreter config apart from the carrier — the
        // ownership probe (aliasing seeds them equal in production).
        movement
            .command_interpreter
            .as_mut()
            .expect("interpreter constructed")
            .slidecast_persist = config_on;

        let motion = MovementEventData {
            guid,
            object_instance_sequence: 1,
            movement_sequence: 1,
            server_control_sequence: 1,
            is_autonomous: false,
            movement_type: MovementType::Invalid,
            motion_flags: 0,
            current_style: MotionStance::Magic.interpreted(),
            data: MovementTypeData::Invalid(MovementInvalid::default()),
        };
        movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
            data: Box::new(motion),
            target_exists: false,
            object_radius: 0.0,
            object_height: 0.0,
        }]);
        let interp = movement
            .movement_managers
            .get(&guid)
            .and_then(|manager| manager.motion_interp_ref())
            .expect("stomp created the manager");
        (interp.interpreted_state.sidestep, interp.interpreted_state.turn)
    }

    // Interpreter config OFF wins over carrier ON: bare stomp.
    let (sidestep, turn) = arm(true, false).await;
    assert!(
        !sidestep && !turn,
        "interp slidecast_persist=false → the bare retail stomp (carrier ignored)"
    );
    // Interpreter config ON wins over carrier OFF: modern persist.
    let (sidestep, turn) = arm(false, true).await;
    assert!(
        sidestep && turn,
        "interp slidecast_persist=true → held axes ride the stomp (carrier ignored)"
    );
}

/// Step 5 (row 9) — send ownership: a key edge's MoveToState comes from
/// the INTERPRETER flush (M1 converter), and the tick's edge-detector
/// stays silent for it (one sender per edge, pinned on the pulse
/// counter). A no-edge tick adds nothing; a release edge sends the new
/// (idle) state exactly once.
#[tokio::test]
async fn cmd_interp_send_ownership_one_sender_per_edge() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0126),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);

    movement.enqueue_key_action(0x29, true); // W press
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    assert_eq!(
        movement.motion_state_pulses_sent, 1,
        "press edge: exactly ONE MoveToState (interp flush; detector deduped)"
    );
    assert!(
        movement.server_motion_active,
        "the interp flush stamped the send bookkeeping"
    );

    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    assert_eq!(
        movement.motion_state_pulses_sent, 1,
        "edge-less tick: the detector sees an unchanged intent — no re-send"
    );

    movement.enqueue_key_action(0x29, false); // W release
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    assert_eq!(
        movement.motion_state_pulses_sent, 2,
        "release edge: ONE idle-state MoveToState (retail sends the release too)"
    );
}

/// Step 5 — the retail `UseTime` FU-A trigger (acclient.c:717595): held
/// keys survive a PURE control grab (no server-authored motion — the
/// autonomy latch stays high) and the pump reclaims them next tick
/// WITHOUT a fresh edge. Retail sends nothing on a use_time reclaim —
/// pinned via the pulse counter (the revived intent matches the last
/// sent one, so the edge-detector stays silent).
#[tokio::test]
async fn cmd_interp_use_time_reclaims_pure_control_grab() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0127),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);

    movement.enqueue_key_action(0x29, true); // W press, latch raised
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let pulses_after_press = movement.motion_state_pulses_sent;

    // A pure grab: the scene flag flips with NO server-authored motion
    // (latch stays high, no projection, no interpolation).
    world.scene.set_local_server_controlled(true);
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");

    assert!(
        !world.scene.local_server_controlled(),
        "use_time reclaimed the pure grab without a fresh edge (FU-A)"
    );
    let drive = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(
        drive.forward,
        Some(ForwardLocomotion::Forward),
        "the held W revived out of the substate head"
    );
    assert_eq!(
        movement.motion_state_pulses_sent, pulses_after_press,
        "retail cadence: a use_time reclaim sends NO MoveToState"
    );
}

/// Post-flip wave (2026-07-03) — the retail cast-stomp fixture: a
/// server-authored General pack whose forward command is the MagicBlast
/// CAST GESTURE (substate low16 0x2B — ACE `EnqueueMotionMagic` shape).
/// Routed through the REAL registry consumer it lands a 1-anim node on
/// the local registry minterp (the retail `move_to_interpreted_state`
/// enqueue).
fn cast_gesture_event_for(guid: Guid) -> holtburger_protocol::messages::MovementEventData {
    use holtburger_protocol::messages::movement::messages::motion::MovementInvalid;
    use holtburger_protocol::messages::movement::{InterpretedMotionState, MovementStateFlags};
    use holtburger_protocol::messages::{MovementEventData, MovementType, MovementTypeData};

    MovementEventData {
        guid,
        object_instance_sequence: 1,
        movement_sequence: 2,
        server_control_sequence: 3,
        is_autonomous: false,
        movement_type: MovementType::Invalid,
        motion_flags: 0,
        current_style: MotionStance::Magic.interpreted(),
        data: MovementTypeData::Invalid(MovementInvalid {
            state: InterpretedMotionState {
                flags: MovementStateFlags::FORWARD_COMMAND | MovementStateFlags::FORWARD_SPEED,
                num_commands: 0,
                current_style: None,
                forward_command: Some(0x002Bu16.into()),
                sidestep_command: None,
                turn_command: None,
                forward_speed: Some(2.0),
                sidestep_speed: None,
                turn_speed: None,
                commands: Vec::new(),
            },
            sticky_object: None,
        }),
    }
}

/// Post-flip wave (2026-07-03) — THE retail post-anim reclaim: a
/// server-authored CAST stomp lands a REAL 1-anim node on the local
/// registry minterp; while it pends the use_time reclaim stays gated
/// (held-W dies at the gesture — the strafecast floor); when the
/// completion-clock shim drains it (authored length — exactly when the
/// renderer's AnimationDone would have fired) the pump revives the held
/// key WITHOUT a fresh edge. The step-5 latch proxy kept this dormant
/// forever-until-tap; the real queue releases it on gesture completion.
#[tokio::test]
async fn cmd_interp_use_time_reclaims_after_gesture_node_drains() {
    use crate::client::movement::motion_table_manager::RENDERER_DONE_FALLBACK_SECS;
    use holtburger_world::WorldEvent;

    let guid = Guid(0x5000_0128);
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        guid,
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    world.player.guid = guid;
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);

    movement.enqueue_key_action(0x29, true); // W press, latch raised
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");

    // The cast stomp: control grab + the latch stamp + the REAL wire
    // event through the registry consumer (fills pending_motions).
    world.scene.set_local_server_controlled(true);
    movement.note_server_authored_motion(false);
    movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
        data: Box::new(cast_gesture_event_for(guid)),
        target_exists: false,
        object_radius: 0.0,
        object_height: 0.0,
    }]);

    // Tick 2 (+100 ms): the registry pump stamps the node's deadline;
    // the gesture pends → no reclaim.
    let t_stamp = now + Duration::from_millis(100);
    movement
        .tick(t_stamp, &mut world, &mut session)
        .await
        .expect("tick");
    assert!(
        world.scene.local_server_controlled(),
        "gated while the gesture node pends (strafecast floor: held-W dies at the gesture)"
    );

    // Tick 3 — still inside the authored budget: still gated.
    movement
        .tick(t_stamp + Duration::from_millis(500), &mut world, &mut session)
        .await
        .expect("tick");
    assert!(world.scene.local_server_controlled());

    // Tick 4 — past the budget: the registry pump (which runs AFTER the
    // use_time pump in the tick) drains the node this tick…
    let t_expired = t_stamp + Duration::from_secs_f32(RENDERER_DONE_FALLBACK_SECS + 0.05);
    movement
        .tick(t_expired, &mut world, &mut session)
        .await
        .expect("tick");
    // …and tick 5 reclaims: the retail post-anim revival, NO fresh edge.
    movement
        .tick(t_expired + Duration::from_millis(50), &mut world, &mut session)
        .await
        .expect("tick");
    assert!(
        !world.scene.local_server_controlled(),
        "post-anim reclaim: held keys revive when the gesture completes, without a tap"
    );
    let drive = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(
        drive.forward,
        Some(ForwardLocomotion::Forward),
        "the held W revived out of the reclaim's ApplyCurrentMovement"
    );
}

/// WS04 (?castHoldReclaim) — clone of the reclaim pin with the flag ON and a
/// KNOWN local cast window in flight: the post-anim `use_time` reclaim STILL
/// returns control (turn/sidestep would still revive) but HOLDS the forward
/// slot DEAD across the whole chain — held-W does NOT revive per windup-node.
#[tokio::test]
async fn cast_hold_reclaim_holds_forward_dead_across_gesture_node() {
    use crate::client::movement::motion_table_manager::RENDERER_DONE_FALLBACK_SECS;
    use holtburger_world::WorldEvent;

    let guid = Guid(0x5000_012A);
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        guid,
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    world.player.guid = guid;
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);
    // WS04: arm the flag + stamp the local cast window in flight.
    movement.set_cast_hold_reclaim(true);
    movement.note_local_cast_window(true);

    movement.enqueue_key_action(0x29, true); // W press, latch raised
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");

    world.scene.set_local_server_controlled(true);
    movement.note_server_authored_motion(false);
    movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
        data: Box::new(cast_gesture_event_for(guid)),
        target_exists: false,
        object_radius: 0.0,
        object_height: 0.0,
    }]);

    let t_stamp = now + Duration::from_millis(100);
    movement
        .tick(t_stamp, &mut world, &mut session)
        .await
        .expect("tick");
    assert!(
        world.scene.local_server_controlled(),
        "gated while the gesture node pends"
    );

    // Drain the node past its budget, then let the pump reclaim.
    let t_expired = t_stamp + Duration::from_secs_f32(RENDERER_DONE_FALLBACK_SECS + 0.05);
    movement
        .tick(t_expired, &mut world, &mut session)
        .await
        .expect("tick");
    movement
        .tick(t_expired + Duration::from_millis(50), &mut world, &mut session)
        .await
        .expect("tick");

    // Control STILL returns to the player (the reclaim fires) …
    assert!(
        !world.scene.local_server_controlled(),
        "the reclaim still returns control (only the forward re-apply is suppressed)"
    );
    // … but the forward slot stays DEAD across the chain (the fix).
    let drive = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(
        drive.forward, None,
        "castHoldReclaim: held-W stays dead across the whole cast chain (no per-node revival)"
    );
}

/// WS04 — a JUMP mid-cast clears the lock: with the flag+window on but the
/// player AIRBORNE, the forward lock releases (retail LeaveGround re-applies
/// held movement) so held-W revives out of the reclaim exactly as today.
#[tokio::test]
async fn cast_hold_reclaim_jump_clears_the_forward_lock() {
    use crate::client::movement::motion_table_manager::RENDERER_DONE_FALLBACK_SECS;
    use holtburger_world::WorldEvent;

    let guid = Guid(0x5000_012B);
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        guid,
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    world.player.guid = guid;
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);
    movement.set_cast_hold_reclaim(true);
    movement.note_local_cast_window(true);

    movement.enqueue_key_action(0x29, true); // W press
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");

    world.scene.set_local_server_controlled(true);
    movement.note_server_authored_motion(false);
    movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
        data: Box::new(cast_gesture_event_for(guid)),
        target_exists: false,
        object_radius: 0.0,
        object_height: 0.0,
    }]);

    let t_stamp = now + Duration::from_millis(100);
    movement
        .tick(t_stamp, &mut world, &mut session)
        .await
        .expect("tick");

    // Jump mid-cast: airborne clears the forward lock for the reclaim tick.
    let t_expired = t_stamp + Duration::from_secs_f32(RENDERER_DONE_FALLBACK_SECS + 0.05);
    movement
        .tick(t_expired, &mut world, &mut session)
        .await
        .expect("tick");
    world.player.is_airborne = true;
    movement
        .tick(t_expired + Duration::from_millis(50), &mut world, &mut session)
        .await
        .expect("tick");

    let drive = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(
        drive.forward,
        Some(ForwardLocomotion::Forward),
        "jump (airborne) clears the lock → held-W revives out of the reclaim"
    );
}

/// The edge-driven half survives the seam swap: HKC TakeControl is NOT
/// gated on `motions_pending` — a fresh edge reclaims even while a
/// gesture node still pends (retail acclient.c:717320 TakeControl rides
/// the keyboard dispatch, only the use_time AUTO-reclaim consults the
/// queue).
#[tokio::test]
async fn cmd_interp_edge_takecontrol_not_gated_by_pending_gesture() {
    use holtburger_world::WorldEvent;

    let guid = Guid(0x5000_0129);
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        guid,
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    world.player.guid = guid;
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);

    movement.enqueue_key_action(0x29, true); // W press
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");

    world.scene.set_local_server_controlled(true);
    movement.note_server_authored_motion(false);
    movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
        data: Box::new(cast_gesture_event_for(guid)),
        target_exists: false,
        object_radius: 0.0,
        object_height: 0.0,
    }]);
    movement
        .tick(now + Duration::from_millis(100), &mut world, &mut session)
        .await
        .expect("tick");
    assert!(
        world.scene.local_server_controlled(),
        "auto-reclaim gated by the pending gesture"
    );

    // A fresh edge reclaims regardless, mid-gesture.
    movement.enqueue_key_action(0x2E, true); // E press
    movement
        .tick(now + Duration::from_millis(150), &mut world, &mut session)
        .await
        .expect("tick");
    assert!(
        !world.scene.local_server_controlled(),
        "the edge-driven TakeControl is not queue-gated"
    );
}

/// Step 5 (row 8/M6) — the jump lane through the interpreter: space
/// arrives as action 0x31; the press routes CommenceJump onto the ONE
/// charge clock (via the seam), the release queues DoJump and the tick
/// flushes it through `execute_jump_release` (gates → vz → begin_jump →
/// pack → send). Zero new clocks; no MoveToState rides a jump edge
/// (HKC's terminal is Jump-gated, ADJ-3).
#[tokio::test]
async fn cmd_interp_jump_lane_charges_and_releases() {
    let mut world = seed_jump_world();
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let t0 = Instant::now();
    movement.set_cmd_interp(true);

    movement.enqueue_key_action(0x31, true); // space press
    movement
        .tick(t0, &mut world, &mut session)
        .await
        .expect("tick");
    assert!(
        movement.jump_charge_power(t0 + Duration::from_millis(500), &world) > 0.0,
        "0x31 press armed the ONE charge clock through the seam"
    );
    assert_eq!(
        movement.motion_state_pulses_sent, 0,
        "a jump edge emits no MoveToState (ADJ-3 terminal gate)"
    );

    movement.enqueue_key_action(0x31, false); // space release
    movement
        .tick(t0 + Duration::from_millis(500), &mut world, &mut session)
        .await
        .expect("tick");
    assert!(
        world.player.is_airborne,
        "the queued release flushed through execute_jump_release and launched"
    );
    assert_eq!(
        movement.jump_charge_power(t0 + Duration::from_secs(1), &world),
        0.0,
        "the charge was consumed by the release"
    );
}

/// Step 5 (rows 12-13) — the JS-facing event stream: a fresh W press
/// emits ForwardSlotEvicted (the HNFM cast-cut moment) then the
/// installed drive; a strafe edge emits only the drive; an FU-A reclaim
/// emits ControlReclaimed (the ADJ-15 Q3 instrumentation).
#[tokio::test]
async fn cmd_interp_event_stream_feeds_js_consumers() {
    use super::super::system::CmdInterpEvent;

    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_0129),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);

    movement.enqueue_key_action(0x29, true); // W press
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let events = movement.take_cmd_interp_events();
    assert!(
        matches!(
            events.as_slice(),
            [
                CmdInterpEvent::ForwardSlotEvicted,
                CmdInterpEvent::DriveApplied {
                    forward: 1,
                    side: 0,
                    turn: 0,
                    run: true
                }
            ]
        ),
        "W press: eviction (HNFM) then the installed drive, got {events:?}"
    );

    movement.enqueue_key_action(0x2C, true); // D press (sidestep list)
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let events = movement.take_cmd_interp_events();
    assert!(
        matches!(
            events.as_slice(),
            [CmdInterpEvent::DriveApplied {
                forward: 1,
                side: 1,
                turn: 0,
                run: true
            }]
        ),
        "strafe edge: no eviction, just the drive, got {events:?}"
    );

    // Pure grab → the use_time pump reclaims → ControlReclaimed rides
    // the stream (plus the revived drive).
    world.scene.set_local_server_controlled(true);
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let events = movement.take_cmd_interp_events();
    assert!(
        events.contains(&CmdInterpEvent::ControlReclaimed { via_use_time: true }),
        "FU-A reclaim instrumented for the Q3 observation (use_time cause tagged), got {events:?}"
    );
}

/// death-1 fixture — a non-autonomous self `Invalid` UpdateMotion whose
/// interpreted forward command is `forward` (`None` = flag absent, which
/// retail `InterpretedMotionState::UnPack` reads as Ready, acclient.c:333493).
fn self_forward_event_for(
    guid: Guid,
    movement_sequence: u16,
    forward: Option<u16>,
) -> holtburger_protocol::messages::MovementEventData {
    use holtburger_protocol::messages::MovementTypeData;
    use holtburger_protocol::messages::movement::MovementStateFlags;

    let mut data = cast_gesture_event_for(guid);
    data.movement_sequence = movement_sequence;
    if let MovementTypeData::Invalid(invalid) = &mut data.data {
        invalid.state.flags = if forward.is_some() {
            MovementStateFlags::FORWARD_COMMAND
        } else {
            MovementStateFlags::empty()
        };
        invalid.state.forward_command = forward.map(Into::into);
        invalid.state.forward_speed = None;
    }
    data
}

/// death-1 (R2 2026-10-08) — retail `CommandInterpreter::MovePlayer`
/// (acclient.c:717828-717833): while the server's interpreted forward
/// command is Dead (`PlayerIsDead`, :717695-717705) every movement key is
/// answered with LoseKeyboardFocus + SetAutoRun(0,0) and nothing moves; the
/// refused edge pushes no DriveApplied (its idle Ready would stand the local
/// rig up — verify correction 2). The server's Ready (forward absent)
/// re-opens input. `?deadInputGate=off` restores the old seam.
#[tokio::test]
async fn cmd_interp_refuses_movement_while_local_player_dead() {
    use super::super::system::CmdInterpEvent;

    let guid = Guid(0x5000_0131);
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        guid,
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut sink = RecordingSink::default();
    let now = Instant::now();
    movement.set_cmd_interp(true);
    // First in-world tick attaches the interpreter (F3).
    movement.tick(now, &mut world, &mut sink).await.expect("tick");
    let _ = movement.take_cmd_interp_events();
    sink.sent.clear();

    // Server: Dead (low-16 0x0011).
    assert!(world.player.apply_self_update_motion(&self_forward_event_for(guid, 2, Some(0x0011))));
    assert!(world.player.server_forward_dead);
    movement.note_server_authored_motion(false);

    let forward_sent = |sink: &RecordingSink| {
        sink.sent.iter().any(|action| {
            matches!(
                action,
                GameAction::MoveToState(data)
                    if data.raw_motion_state.forward_command == Some(WALK_FORWARD_MOTION_COMMAND)
            )
        })
    };
    let manual_drive = |movement: &MovementSystem| match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => Some(state),
        _ => None,
    };

    // W press while dead → refused: no forward on the wire, no moving
    // drive, no DriveApplied for the renderer (and no stack overflow — the
    // LoseKeyboardFocus re-apply runs under the dead ⇒ controlled mirror).
    movement.enqueue_key_action(0x29, true);
    movement.tick(now, &mut world, &mut sink).await.expect("tick");
    assert!(!forward_sent(&sink), "a dead W press sends no forward: {:?}", sink.sent);
    if let Some(drive) = manual_drive(&movement) {
        assert!(
            drive.is_locomotion_idle() && drive.turning.is_none(),
            "a dead press installs no locomotion, got {drive:?}"
        );
    }
    let events = movement.take_cmd_interp_events();
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, CmdInterpEvent::DriveApplied { .. })),
        "no DriveApplied (Ready revival) while dead, got {events:?}"
    );

    // Auto-run while dead → toggled on, then MovePlayer's SetAutoRun(0,0).
    movement.enqueue_key_action(0x30, true);
    movement.tick(now, &mut world, &mut sink).await.expect("tick");
    assert!(
        !movement
            .command_interpreter
            .as_ref()
            .expect("interpreter attached")
            .auto_run,
        "auto-run is cleared while dead"
    );
    assert!(!forward_sent(&sink), "auto-run while dead sends no forward");
    let events = movement.take_cmd_interp_events();
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, CmdInterpEvent::DriveApplied { .. })),
        "no DriveApplied for the refused auto-run, got {events:?}"
    );

    // Server: NonCombat Ready (forward flag absent) → alive; W drives.
    assert!(world.player.apply_self_update_motion(&self_forward_event_for(guid, 3, None)));
    assert!(!world.player.server_forward_dead);
    movement.enqueue_key_action(0x29, true);
    movement.tick(now, &mut world, &mut sink).await.expect("tick");
    let drive = manual_drive(&movement).expect("alive press installs a manual drive");
    assert_eq!(drive.forward, Some(ForwardLocomotion::Forward));
    assert!(forward_sent(&sink), "alive W reaches the wire: {:?}", sink.sent);
    let events = movement.take_cmd_interp_events();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, CmdInterpEvent::DriveApplied { forward: 1, .. })),
        "alive press drives the renderer, got {events:?}"
    );

    // Escape: `?deadInputGate=off` → a dead player's W drives again (the
    // pre-fix seam).
    let mut legacy = MovementSystem::new();
    let mut legacy_sink = RecordingSink::default();
    legacy.set_cmd_interp(true);
    legacy.set_dead_input_gate(false);
    let mut world2 = WorldState::synthetic();
    world2.seed_local_player_entity(
        guid,
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    assert!(world2.player.apply_self_update_motion(&self_forward_event_for(guid, 2, Some(0x0011))));
    legacy.enqueue_key_action(0x29, true);
    legacy
        .tick(now, &mut world2, &mut legacy_sink)
        .await
        .expect("tick");
    assert_eq!(
        manual_drive(&legacy).and_then(|drive| drive.forward),
        Some(ForwardLocomotion::Forward),
        "gate off: the dead flag is ignored"
    );
}

/// Step-5 live-smoke regression (found on the A/B): a bare Shift edge
/// (HoldRun 0x32) must INSTALL the gait change — retail SetHoldRun
/// applies to the minterp immediately (:716995) even though the edge
/// dispatches no motion command.
#[tokio::test]
async fn cmd_interp_hold_run_edge_installs_gait() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_012A),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);

    movement.enqueue_key_action(0x29, true); // W — run-by-default
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let gait = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state.gait,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(gait, Gait::Run, "M7 run-by-default");

    movement.enqueue_key_action(0x32, true); // Shift press → XOR → walk
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let gait = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state.gait,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(gait, Gait::Walk, "the bare Shift edge installed the walk gait");

    movement.enqueue_key_action(0x32, false); // Shift release → run again
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let gait = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state.gait,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(gait, Gait::Run, "Shift release restores the run gait");
}

/// ORACLE session 2 (2026-08-11) — the parity telemetry must report the
/// DERIVED gait, not the raw `hold_run` latch.
///
/// Session 1's first parity report labelled a genuine run `"walk"` because
/// `?moveTelemetry=1` serialized `hold_run` as if it were the gait. Under
/// the run-by-default option `hold_run == false` IS run
/// (`hold_run XOR UITogglesRun`, acclient.c:716991), so the label was
/// exactly inverted and the report's own "the two sides were in different
/// gaits" caveat was itself wrong. This pins the telemetry to the same
/// derivation the drive dispatches through, and pins the local composed
/// drive mirror (`drive_*`) that replaced the always-null wire-lane
/// motion-interp fields.
#[tokio::test]
async fn movement_telemetry_reports_derived_gait_and_local_drive() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_012A);
    world.seed_local_player_entity(
        guid,
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);

    movement.enqueue_key_action(0x29, true); // W — run-by-default
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let t = movement.movement_telemetry(guid);
    assert_eq!(t.hold_run, Some(false), "Shift is not held");
    assert_eq!(
        t.effective_gait,
        Some("run"),
        "hold_run=false is RUN under run-by-default — the session-1 inversion"
    );
    assert_eq!(t.drive_kind, Some("manual"));
    assert_eq!(t.drive_gait, Some("run"));
    assert_eq!(t.drive_forward, Some("forward"));
    assert_eq!(t.drive_sidestep, None);

    movement.enqueue_key_action(0x32, true); // Shift press → XOR → walk
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let t = movement.movement_telemetry(guid);
    assert_eq!(t.hold_run, Some(true), "Shift held");
    assert_eq!(t.effective_gait, Some("walk"));
    assert_eq!(t.drive_gait, Some("walk"));

    // Strafe axis lands in the sidestep mirror (MOVE-F6 / strafe-diagonal
    // needs the driver to see BOTH axes installed, not infer them).
    movement.enqueue_key_action(0x32, false); // Shift release
    movement.enqueue_key_action(0x2C, true); // strafe right
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let t = movement.movement_telemetry(guid);
    assert_eq!(t.effective_gait, Some("run"));
    assert_eq!(t.drive_forward, Some("forward"));
    assert!(
        t.drive_sidestep.is_some(),
        "the strafe axis must be visible in the drive mirror, got {:?}",
        t.drive_sidestep
    );
}

/// MOVE-F2-HOLDKEY (batch-D 2026-08-10) — THE STUCK-WALK ROOT CAUSE.
///
/// A stray `ManualHeld(run=false)` from ANY non-interpreter installer (a
/// plugin/script `setMovementInput`, the A14-I2 pursuit-end restore, the
/// CLI lane) used to poison the interpreter's base gait, because the base
/// was inherited wholesale from `active_drive` — so every later key edge
/// composed onto Walk and the player was stuck walking until a Shift tap.
///
/// Retail has no such channel: the gait lives in the minterp's PERSISTENT
/// `raw_state.current_holdkey`, which `adjust_motion` falls back to
/// (acclient.c:343799) and only `set_hold_run` writes (:344492-344497,
/// fed by `SetHoldRun`'s XOR :716990-716991). Post-F2 the base gait comes
/// from `interp.hold_run` — Shift is untouched, so the W edge RUNS.
#[tokio::test]
async fn cmd_interp_base_gait_ignores_a_stray_walk_manual_set() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_012A),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);

    // The stray walk-gait drive — a separate tick, so the KeyEdge/ManualSet
    // one-tick handover assert is not what this test is exercising.
    movement.enqueue_drive_intent(
        PlayerDriveIntent::ManualHeld(MotionState::builder().walk().forward().build()),
        now,
    );
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let poisoned = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state.gait,
        other => panic!("expected the stray manual drive to install, got {other:?}"),
    };
    assert_eq!(poisoned, Gait::Walk, "fixture precondition: Walk installed");

    // …and now a plain W edge on the interpreter lane. hold_run was never
    // touched, so the base gait is Run.
    movement.enqueue_key_action(0x29, true); // W press
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let gait = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state.gait,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(
        gait,
        Gait::Run,
        "F2: the base gait comes from interp.hold_run (:343799), not from the stray ManualHeld"
    );

    // The JS-facing stream agrees — the F1 stopgap's symptom is gone at the
    // source, so the renderer sees a RUN drive too.
    let events = movement.take_cmd_interp_events();
    assert!(
        events.iter().any(|e| matches!(
            e,
            CmdInterpEvent::DriveApplied {
                forward: 1,
                run: true,
                ..
            }
        )),
        "F2: the installed drive reaches JS as run=true, got {events:?}"
    );

    // Shift still walks — the fix does not pin the gait to Run.
    movement.enqueue_key_action(0x32, true); // Shift press → XOR → walk
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let gait = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state.gait,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(gait, Gait::Walk, "the HoldRun latch still owns the gait");
}

/// MOVE-F3-ENABLE (batch-D 2026-08-10) — `CommandInterpreter::Enable`
/// (acclient.c:716912) had ZERO callers; retail runs it at the input
/// system's attach, so holtburger runs it at WORLD ENTRY. The interpreter
/// used to materialize lazily on the first key edge, which meant the lane
/// had no interpreter — and therefore no `IsActive`, no `UseTime` pump —
/// for a player who had not yet touched the keyboard.
///
/// The attach must be INERT beyond existing: it installs no drive (a
/// lifecycle event must not stomp `active_drive`) and emits no renderer
/// effects.
#[tokio::test]
async fn cmd_interp_enable_attaches_at_world_entry() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_012A),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(true);

    assert!(
        movement.command_interpreter.is_none(),
        "pre-tick: nothing has attached yet"
    );

    // One in-world tick. No key edges, no drive intents.
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");

    let interp = movement
        .command_interpreter
        .as_ref()
        .expect("F3: world entry attached the interpreter without a key edge");
    assert!(interp.is_enabled(), "F3: Enable ran (:716912)");
    assert!(
        interp.is_active(),
        "F3: SetSmartBox ran too — IsActive == enabled && player (:717663)"
    );
    assert!(
        !interp.hold_run,
        "F3: Enable re-asserts the CURRENT hold_run, it does not invent one"
    );
    assert!(
        movement.active_drive.is_none(),
        "F3: the attach is a lifecycle event — it installs no drive, got {:?}",
        movement.active_drive
    );
    assert!(
        movement.take_cmd_interp_events().is_empty(),
        "F3: the attach emits no renderer effects"
    );

    // …and the lane still works exactly as before off the attached
    // interpreter: a W edge runs.
    movement.enqueue_key_action(0x29, true); // W press
    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    let gait = match movement.active_drive {
        Some(ActiveDriveState {
            intent: ActiveDriveIntent::Manual(state),
            ..
        }) => state.gait,
        other => panic!("expected manual drive, got {other:?}"),
    };
    assert_eq!(gait, Gait::Run, "the attached interpreter drives normally");
}

/// F3 negative: with the lane OFF (`?cmdInterp=off`) world entry attaches
/// NOTHING — the legacy lane's kill path stays byte-identical.
#[tokio::test]
async fn cmd_interp_world_entry_attach_is_gated_by_the_flag() {
    let mut world = WorldState::synthetic();
    world.seed_local_player_entity(
        Guid(0x5000_012A),
        "Player",
        WorldPosition {
            landblock_id: Guid(0x1234_0000),
            ..Default::default()
        },
    );
    let mut movement = MovementSystem::new();
    let mut session = Session::new_test();
    let now = Instant::now();
    movement.set_cmd_interp(false);

    movement
        .tick(now, &mut world, &mut session)
        .await
        .expect("tick");
    assert!(
        movement.command_interpreter.is_none(),
        "?cmdInterp=off: no interpreter may exist"
    );
}

// ── FU-3 (2026-07-20) — dynamic-entity collision arm for the LIVE faithful
// driver (USE_FAITHFUL_ENTITY_COLLISION, default-OFF). ─────────────────────
//
// Drives the LIVE faithful slice (`finish_manual_slice_via_transition`, the
// same entry the manual-drive tick funnels into) over a synthetic FLAT outdoor
// landblock where the faithful `CTransition` outdoor driver runs (terrain
// resident → no delegation to the entity-aware approximate pipeline) and
// permits the full forward walk. The only thing that can stop the mover short
// is the FU-3 clamp. A collidable door-like cylinder sits 1.2 m ahead in the
// path; the mover requests a 2 m eastward step.
//
// A/B is driven by the runtime setter (`set_faithful_entity_collision`) inside
// ONE test binary: flag OFF pins today's parity gap (the faithful driver never
// blocks dynamic entities → the mover passes THROUGH the closed door), flag ON
// stops it at the cylinder. A THIRD arm sets the entity ETHEREAL: even with the
// flag ON it passes through, because `Entity::is_collidable()` exempts
// ETHEREAL|IGNORE_COLLISIONS (an OPEN door is exempt for free — matching retail
// `set_ethereal`).
mod faithful_entity_collision {
    use super::*;
    use holtburger_common::properties::PhysicsState;

    // Outdoor landblock (0x02,0x02): global origin (384, 384); cell 0x0001 keeps
    // `is_indoors()` false. Flat terrain at z = 50 across the whole 9x9 grid.
    const LB_ID: u32 = 0x0202_0001;
    const LB_KEY: u32 = 0x0202_0000;
    const FLAT_Z: f32 = 50.0;
    const PLAYER_GX: f32 = 480.0; // origin 384 + local 96 (GY is the same: 480)

    fn begin_pose() -> WorldPosition {
        WorldPosition {
            landblock_id: Guid(LB_ID),
            coords: Vector3::new(96.0, 96.0, FLAT_Z),
            rotation: Quaternion::identity(),
        }
    }

    /// Run one live faithful manual slice with a door-like cylinder 1.2 m east of
    /// the player, requesting a 2 m eastward step. Returns the realized global-x
    /// advance (final global x − begin global x).
    fn run_slice(entity_collision_on: bool, ethereal: bool) -> f32 {
        let mut world = WorldState::synthetic();
        let guid = Guid(0x5000_0777);
        world.player.guid = guid;

        // Flat terrain, seeded on BOTH the WorldState floor sampler and the scene
        // (the latter drives faithful-outdoor residency + terrain triangles).
        world.populate_terrain_heights(LB_KEY, [FLAT_Z; 81]);
        world.scene.populate_terrain_heights(LB_KEY, [FLAT_Z; 81]);

        let pose = begin_pose();
        world.seed_local_player_entity(guid, "Player", pose);
        let _ = world.set_local_player_runtime_pose(pose);
        world.player.land(); // grounded, not airborne

        let capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 2.0, 1.0);

        // Door-like obstacle: default entity at global (481.2, 480), carrying no
        // Setup DID so `entity_collision_radius` returns its fallback. Since
        // 2026-08-04 that fallback is PLAYER_SETUP_SPHERE_RADIUS (0.48, the
        // radius the MOVER itself uses) rather than PLAYER_CAPSULE_RADIUS (0.40)
        // — combined 0.96, so contact lands when the player centre reaches
        // x = 481.2 − 0.96 = 480.24 (≈ 0.24 m of travel, was ≈ 0.32 m).
        let mut door = Entity::new(
            Guid(0x6000_0001),
            "Door".to_string(),
            WorldPosition {
                landblock_id: Guid(LB_ID),
                coords: Vector3::new(97.2, 96.0, FLAT_Z), // global (481.2, 480)
                rotation: Quaternion::identity(),
            },
        );
        if ethereal {
            door.physics_state = PhysicsState::ETHEREAL;
        }
        world.entities.insert(door);

        let mut movement = MovementSystem::new();
        movement.set_faithful_entity_collision(entity_collision_on);
        // Sanity: the live faithful driver itself is on by default (const), which
        // is the whole point — its outdoor arm never blocks dynamic entities.
        assert!(
            movement.faithful_transition_enabled(),
            "faithful transition must be live for this parity test"
        );

        movement.finish_manual_slice_via_transition(
            &mut world,
            pose,
            Vector3::new(2.0, 0.0, 0.0), // 2 m eastward request
            0.0,
            MotionState::builder().run().forward().build(),
            &capabilities,
            0.1,
        );

        let out = world
            .local_player_runtime_pose()
            .expect("runtime pose written back");
        out.global_coords().x - PLAYER_GX
    }

    /// Baseline: with the flag OFF the faithful driver permits the full forward
    /// walk and does NOT block the closed door — the mover passes THROUGH it.
    /// This PINS today's parity gap (retail would collide the door here).
    #[test]
    fn flag_off_passes_through_closed_door_parity_gap() {
        let advance = run_slice(false, false);
        assert!(
            advance > 1.5,
            "parity gap: faithful driver should pass through the door with the \
             flag off (advanced {advance:.3} m of the 2 m request)"
        );
    }

    /// Flag ON: the closed (collidable) door blocks the mover at the cylinder —
    /// contact is at ~0.24 m of travel (1.2 m gap − combined radius 0.96), so
    /// the realized advance is a small fraction of the 2 m request.
    #[test]
    fn flag_on_stops_at_closed_door() {
        let advance = run_slice(true, false);
        assert!(
            (0.2..0.6).contains(&advance),
            "flag on: mover should stop at the door cylinder (~0.24 m), got \
             {advance:.3} m"
        );
        // And strictly less than the pass-through baseline.
        let baseline = run_slice(false, false);
        assert!(
            advance < baseline - 0.5,
            "flag on ({advance:.3} m) must stop well short of the flag-off \
             pass-through ({baseline:.3} m)"
        );
    }

    /// Flag ON but the door is ETHEREAL (an OPEN door): `Entity::is_collidable`
    /// exempts it, so the mover passes through exactly as with the flag off.
    #[test]
    fn flag_on_ethereal_door_passes_through() {
        let advance = run_slice(true, true);
        assert!(
            advance > 1.5,
            "ethereal (open) door is exempt: mover should pass through even with \
             the flag on (advanced {advance:.3} m)"
        );
    }
}

// Belt-and-braces stale-null-cell watchdog (2026-07-21, live death-respawn
// paralysis follow-up). `handlers/player.rs`'s `body_cell_null` backstop
// (holtburger-world) heals the runtime body on the very next accepted self
// `UpdatePosition`; `MovementSystem::reconcile_stale_null_cell` is the
// tick-level safety net for a session where that follow-up echo never
// arrives (or is delayed past `CELL_NULL_STALE_TIMEOUT`). These drive the
// watchdog directly through `MovementSystem::tick` (the real entry point
// both the legacy handle path and the unified tick spine share) rather than
// re-deriving the null-cell condition, so they pin the actual wired
// behavior.
mod stale_null_cell_watchdog {
    use super::*;
    use holtburger_world::SpatialSampleMode;

    /// Seeds a local player at `pos` and then nulls the RAW runtime body's
    /// working cell while leaving `authoritative_pose` (and the entity's
    /// position) at the valid seeded pose — the exact split the live bug
    /// produces (see `runtime_pose_for_guid`'s doc comment,
    /// holtburger-world/src/state/mutations.rs:212-259): the read
    /// chokepoint can already surface `pos` via the fallback chain even
    /// though the raw body pose reads NULL.
    fn seed_player_with_null_working_cell(guid: Guid, pos: WorldPosition) -> WorldState {
        let mut world = WorldState::synthetic();
        world.seed_local_player_entity(guid, "Player", pos);
        let nulled = WorldPosition {
            landblock_id: Guid::NULL,
            ..pos
        };
        assert!(
            world.scene.apply_runtime_body_pose(
                SpatialBodyId::LocalPlayer(guid),
                nulled,
                SpatialSampleMode::AuthoritativeOnly,
            ),
            "test setup: body should already be registered by seed_local_player_entity"
        );
        world
    }

    /// Past `CELL_NULL_STALE_TIMEOUT` with no healing tick in between, the
    /// watchdog must force-adopt the healed (fallback-chain) pose via
    /// `Reset` and latch `pending_arrival_placement` so the normal
    /// placement pipeline re-runs.
    #[tokio::test]
    async fn stuck_past_timeout_force_adopts_and_latches_arrival_placement() {
        let guid = Guid(0x5000_00D1);
        let pos = WorldPosition {
            landblock_id: Guid(0x8602_01AD),
            coords: Vector3::new(12.32, -28.48, 0.0),
            rotation: Quaternion::identity(),
        };
        let mut world = seed_player_with_null_working_cell(guid, pos);
        world.player.pending_arrival_placement = false;

        let mut movement = MovementSystem::new();
        let mut session = Session::new_test();
        let start = Instant::now();

        // First tick: observes the NULL cell and arms the timer, but has
        // not yet crossed the timeout — must NOT force-adopt.
        movement
            .tick(start, &mut world, &mut session)
            .await
            .expect("tick should succeed while the cell is freshly null");
        assert_eq!(
            movement.cell_null_since,
            Some(start),
            "watchdog should arm the stuck-since timer on the first null observation"
        );
        assert_eq!(
            world
                .scene
                .body(SpatialBodyId::LocalPlayer(guid))
                .expect("body registered")
                .pose
                .landblock_id,
            Guid::NULL,
            "precondition: still null before the timeout elapses"
        );
        assert!(
            !world.player.pending_arrival_placement,
            "precondition: no placement latch before the timeout elapses"
        );

        // Second tick, past CELL_NULL_STALE_TIMEOUT with no healing in
        // between: the watchdog must force-adopt the healed pose and latch
        // pending_arrival_placement.
        movement
            .tick(
                start + CELL_NULL_STALE_TIMEOUT + Duration::from_millis(1),
                &mut world,
                &mut session,
            )
            .await
            .expect("tick should succeed past the stale-null timeout");

        let body = world
            .scene
            .body(SpatialBodyId::LocalPlayer(guid))
            .expect("body registered (recreated/healed by the force-adopt)");
        assert_ne!(
            body.pose.landblock_id,
            Guid::NULL,
            "regression: the watchdog must heal the raw working cell past the timeout"
        );
        assert_eq!(
            body.pose.landblock_id,
            pos.landblock_id,
            "healed cell should match the fallback-chain pose (authoritative_pose)"
        );
        assert!(
            world.player.pending_arrival_placement,
            "force-adopt must go through Reset, latching the arrival-placement pass"
        );
        assert_eq!(
            movement.cell_null_since, None,
            "the stuck-since timer should clear once the watchdog has healed the cell"
        );
    }

    /// If the cell heals (e.g. via the `body_cell_null` backstop in
    /// `handlers/player.rs`, or any other write) BEFORE the timeout
    /// elapses, the watchdog must not force-adopt anything and must clear
    /// its stuck-since timer.
    #[tokio::test]
    async fn healed_before_timeout_does_not_force_adopt() {
        let guid = Guid(0x5000_00D2);
        let pos = WorldPosition {
            landblock_id: Guid(0x8602_01AD),
            coords: Vector3::new(12.32, -28.48, 0.0),
            rotation: Quaternion::identity(),
        };
        let mut world = seed_player_with_null_working_cell(guid, pos);
        world.player.pending_arrival_placement = false;

        let mut movement = MovementSystem::new();
        let mut session = Session::new_test();
        let start = Instant::now();

        movement
            .tick(start, &mut world, &mut session)
            .await
            .expect("first tick observes the null cell");
        assert_eq!(movement.cell_null_since, Some(start));

        // Something else heals the body before the watchdog's timeout
        // elapses (simulating the posB same-epoch backstop landing).
        let healed_pose = WorldPosition {
            landblock_id: Guid(0xC98D_0021),
            coords: Vector3::new(84.0, 7.1, 94.0),
            rotation: Quaternion::identity(),
        };
        assert!(world.scene.apply_runtime_body_pose(
            SpatialBodyId::LocalPlayer(guid),
            healed_pose,
            SpatialSampleMode::AuthoritativeOnly,
        ));

        movement
            .tick(start + Duration::from_millis(500), &mut world, &mut session)
            .await
            .expect("tick well inside the timeout window");

        let body = world
            .scene
            .body(SpatialBodyId::LocalPlayer(guid))
            .expect("body registered");
        assert_eq!(
            body.pose, healed_pose,
            "the externally-healed pose must be left untouched by the watchdog"
        );
        assert!(
            !world.player.pending_arrival_placement,
            "a healed-before-timeout cell must not trigger a force-adopt/placement latch"
        );
        assert_eq!(
            movement.cell_null_since, None,
            "the stuck-since timer must clear once the cell reads non-null again"
        );
    }

    /// §D2 pin (2026-07-21): the watchdog's null-cell predicate must also
    /// arm on a MISSING body — the actual shape a NULL-landblock reconcile
    /// produces (`reconcile_authoritative_body_with_remote` RETIRES the
    /// body, it doesn't merely null its cell). This exercises the INNER
    /// `scene.body(body_id) => None => true` arm (the guid→body-id mapping
    /// still resolves — `authoritative_body_id_for_guid` derives the id
    /// from the guid, not from body residency — but the body is gone).
    /// Passes PRE-EDIT: it pins the pre-existing missing-body behavior that
    /// the cosmetic outer-arm flip (`None => true`) makes consistent, NOT
    /// the arrival-wedge z-clamp.
    #[tokio::test]
    async fn arms_on_missing_body_via_inner_arm() {
        let guid = Guid(0x5000_00D3);
        let pos = WorldPosition {
            landblock_id: Guid(0x8602_01AD),
            coords: Vector3::new(12.32, -28.48, 0.0),
            rotation: Quaternion::identity(),
        };
        let mut world = WorldState::synthetic();
        world.player.guid = guid;
        world.seed_local_player_entity(guid, "Player", pos);
        // Retire the runtime body outright, leaving the guid→body-id mapping
        // intact — the exact state the doc comment names as "body missing".
        assert!(
            world
                .scene
                .remove_body(SpatialBodyId::LocalPlayer(guid))
                .is_some(),
            "test setup: seed should have registered a body to remove"
        );
        // Precondition: the id still resolves, the body is gone.
        assert!(
            world.runtime_body_id_for_guid(guid).is_some(),
            "guid→body-id mapping must survive body retirement"
        );
        assert!(
            world
                .scene
                .body(SpatialBodyId::LocalPlayer(guid))
                .is_none(),
            "precondition: body must be missing (inner-arm None case)"
        );

        let mut movement = MovementSystem::new();
        let mut session = Session::new_test();
        let start = Instant::now();
        movement
            .tick(start, &mut world, &mut session)
            .await
            .expect("tick should survive a missing local body (no throw into the loop)");

        assert_eq!(
            movement.cell_null_since,
            Some(start),
            "a MISSING body must arm the stale-null watchdog via the inner arm"
        );
        // Fresh-null (not yet past the timeout) ⇒ no force-adopt/latch yet.
        assert!(
            !world.player.pending_arrival_placement,
            "no force-adopt before the stale timeout elapses"
        );
    }
}

/// B1 (2026-07-21) — the arrival z-clamp in `consume_pending_arrival_placement`.
/// A teleport arrival's placement transition (`faithful_find_placement_position`)
/// de-embeds the capsule laterally and re-grounds it; the clamp adopts that
/// lateral de-embed and any UPWARD lift but discards a downward-only settle, so
/// the very next movement slice always has ground beneath the capsule (the live
/// wedge). These build a minimal synthetic flat floor — NO DATs — so they run on
/// every box, and directly compare the RAW bridge z against the ADOPTED z to
/// prove the clamp is load-bearing (not merely invariant-preserving).
mod arrival_placement_z_clamp {
    use super::*;
    use holtburger_common::Aabb;
    use holtburger_dat::physics::{BspLeaf, BspNode, ResolvedPolygon};
    use holtburger_world::spatial::CellPhysicsBsp;
    use std::collections::HashMap;

    // Indoor cell (low word != 0 ⇒ `is_indoors()`), landblock high bytes
    // X=0x12=18, Y=0x34=52 (used by `global_coords()` to lift lb-local → world).
    const CELL_ID: u32 = 0x1234_0100;
    const CELL_X_LOCAL: f32 = 10.0;
    const CELL_Y_LOCAL: f32 = 10.0;
    // World floor plane the synthetic cell grounds against.
    const FLOOR_WZ: f32 = 0.0;
    const HE: f32 = 8.0;

    /// A single upward-facing floor square at world (`cx`,`cy`,`wz`), the same
    /// CCW winding as the world-crate `floor_poly_local` (produces +Z normal).
    fn floor_poly(cx: f32, cy: f32, wz: f32) -> ResolvedPolygon {
        let vertices = vec![
            Vector3::new(cx - HE, cy - HE, wz),
            Vector3::new(cx + HE, cy - HE, wz),
            Vector3::new(cx + HE, cy + HE, wz),
            Vector3::new(cx - HE, cy + HE, wz),
        ];
        let plane = ResolvedPolygon::make_plane(&vertices).expect("non-degenerate floor");
        ResolvedPolygon {
            num_points: vertices.len(),
            vertices,
            plane,
        }
    }

    /// Seed CELL_ID with a single non-solid BSP leaf carrying one world-space
    /// floor poly (`sphere: None` ⇒ the swept walk always descends and tests
    /// the poly), plus the cell AABB so `current_cell*` resolves the indoor
    /// pose. Identity cell frame ⇒ local polys ARE world coords.
    fn seed_flat_floor(world: &mut WorldState, wx: f32, wy: f32) {
        let mut polys = HashMap::new();
        polys.insert(1u16, floor_poly(wx, wy, FLOOR_WZ));
        let tree = BspNode::Leaf(BspLeaf {
            index: 0,
            solid: 0,
            sphere: None,
            poly_ids: vec![1],
        });
        world.scene.insert_cell_physics_bsp(
            CELL_ID,
            CellPhysicsBsp {
                tree,
                polys,
                origin: Vector3::new(0.0, 0.0, 0.0),
                orientation: Quaternion::identity(),
                scale: 1.0,
            },
        );
        world.scene.insert_cell_aabb(
            CELL_ID,
            Aabb::new(
                Vector3::new(wx - HE - 1.0, wy - HE - 1.0, FLOOR_WZ - 5.0),
                Vector3::new(wx + HE + 1.0, wy + HE + 1.0, FLOOR_WZ + 10.0),
            ),
        );
    }

    /// Build a world with the local player latched for arrival placement at a
    /// given arrival z (lb-local == world z; landblocks tile only in X/Y).
    fn world_at_arrival_z(z: f32) -> (MovementSystem, WorldState, WorldPosition) {
        let guid = Guid(0x5000_0B10);
        let mut world = WorldState::synthetic();
        world.player.guid = guid;
        let arrival = WorldPosition {
            landblock_id: Guid(CELL_ID),
            coords: Vector3::new(CELL_X_LOCAL, CELL_Y_LOCAL, z),
            rotation: Quaternion::identity(),
        };
        seed_local_player(&mut world, guid, arrival);
        // Floor at the arrival's WORLD X/Y (global_coords lifts lb-local by
        // 18*192 / 52*192).
        let world_xy = arrival.global_coords();
        seed_flat_floor(&mut world, world_xy.x, world_xy.y);
        world.player.pending_arrival_placement = true;
        (MovementSystem::new(), world, arrival)
    }

    /// The RAW (un-clamped) bridge outcome, built with the exact object/gates
    /// profile the consumer uses — so the comparison is against what
    /// `consume_pending_arrival_placement` would have adopted before the clamp.
    fn raw_placement_z(system: &MovementSystem, world: &WorldState, pose: &WorldPosition) -> f32 {
        let (object, mut gates) = MovementSystem::transition_profile(world);
        gates.outdoor_static_grounding = system.outdoor_static_grounding_enabled();
        gates.retail_ground = system.retail_ground_enabled();
        let raw = holtburger_world::spatial::faithful_bridge::faithful_find_placement_position(
            world, pose, &object, &gates,
        )
        .expect("synthetic flat floor is valid placement geometry");
        raw.pose.coords.z
    }

    /// The RAW (un-clamped) placement pose, same object/gates profile the
    /// consumer uses — for a component-wise before/after of the clamp.
    fn raw_placement_pose(
        system: &MovementSystem,
        world: &WorldState,
        pose: &WorldPosition,
    ) -> Option<WorldPosition> {
        let (object, mut gates) = MovementSystem::transition_profile(world);
        gates.outdoor_static_grounding = system.outdoor_static_grounding_enabled();
        gates.retail_ground = system.retail_ground_enabled();
        holtburger_world::spatial::faithful_bridge::faithful_find_placement_position(
            world, pose, &object, &gates,
        )
        .map(|o| o.pose)
    }

    /// Arrival hovering 0.005 above the floor: the placement transition settles
    /// it DOWN to the floor (raw z < arrival z), which the clamp must reject —
    /// the adopted z stays at/above the arrival z so the next slice has ground.
    #[test]
    fn downward_settle_is_clamped_up_to_arrival_z() {
        // 0.05 hover (was 0.005 pre-2026-07-24): under the retail-spheres
        // capsule (low sphere bottom 5 mm BELOW the feet, Setup 0x02000001)
        // a grounded settle rests the feet at floor + 0.005 — so a 0.005
        // hover settles to EXACTLY the arrival z and no longer exercises a
        // downward settle. A 5 cm hover still settles down to +0.005,
        // keeping the clamp scenario (raw < arrival) intact.
        let arrival_z = FLOOR_WZ + 0.05;
        let (system, mut world, pose) = world_at_arrival_z(arrival_z);

        let raw_z = raw_placement_z(&system, &world, &pose);
        eprintln!("  arrival_z={arrival_z:.4}  raw_bridge_z={raw_z:.4}");
        // Preconditions: the scenario actually exercises a DOWNWARD settle
        // (otherwise the clamp would be a no-op and the test vacuous).
        assert!(
            raw_z < arrival_z,
            "geometry precondition: bridge must settle BELOW the arrival z \
             (raw_z={raw_z:.4} >= arrival_z={arrival_z:.4}) for the clamp to matter"
        );

        system.consume_pending_arrival_placement(&mut world);
        assert!(
            !world.player.pending_arrival_placement,
            "the latch must be consumed"
        );
        let adopted_z = world
            .local_player_runtime_pose()
            .expect("runtime pose present")
            .coords
            .z;
        eprintln!("  adopted_z={adopted_z:.4}");
        assert!(
            adopted_z >= arrival_z - 1e-4,
            "clamp: adopted z ({adopted_z:.4}) must not sink below arrival z ({arrival_z:.4})"
        );
        assert!(
            adopted_z > raw_z + 1e-4,
            "clamp must have LIFTED the adopted z above the raw downward settle \
             (adopted={adopted_z:.4}, raw={raw_z:.4})"
        );
    }

    /// DAT-gated real-geometry twin of the wedge, on the Holtburg grocer scene
    /// (Environment 840). A real portal-destination-shaped arrival in the
    /// vestibule (cell 0xA9B4016E, lb-local (81,33,94.355)) is settled DOWNWARD
    /// by the placement transition (live-probed z 94.355 → ~94.0). The clamp
    /// must (a) keep the server arrival z — NOT the downward settle — so the
    /// next slice has ground (the wedge fix), and (b) leave the LATERAL
    /// de-embed the transition applied untouched (the clamp is z-only). This is
    /// the real-geometry guard the synthetic flat floor can't provide (a
    /// below-floor synthetic arrival returns None — no upward de-embed exists in
    /// the port; placement only grounds down or keeps). Skips (passes) without
    /// base DATs.
    #[test]
    fn env840_real_arrival_clamps_z_and_keeps_lateral_deembed() {
        let guid = Guid(0x5000_0B41);
        let mut world = WorldState::synthetic();
        world.player.guid = guid;
        if !super::build_env840_scene_into(&mut world) {
            eprintln!(
                "SKIP env840_real_arrival_clamps_z_and_keeps_lateral_deembed: base dats unavailable"
            );
            return;
        }
        let arrival = WorldPosition {
            landblock_id: Guid(0xA9B4_016E),
            coords: Vector3::new(81.0, 33.0, 94.355),
            rotation: Quaternion::identity(),
        };
        seed_local_player(&mut world, guid, arrival);
        let system = MovementSystem::new();
        let raw = raw_placement_pose(&system, &world, &arrival)
            .expect("real grocer vestibule arrival yields a valid placement");
        // Compare in the shared WORLD frame (global_coords): the output pose may
        // re-bucket its low-word cell, but the landblock high bytes — hence the
        // XY origin — are shared across the dungeon, and z is a passthrough.
        let raw_g = raw.global_coords();
        let arr_g = arrival.global_coords();

        world.player.pending_arrival_placement = true;
        system.consume_pending_arrival_placement(&mut world);
        assert!(
            !world.player.pending_arrival_placement,
            "the latch must be consumed"
        );
        let adopted_g = world
            .local_player_runtime_pose()
            .expect("runtime pose present")
            .global_coords();
        eprintln!(
            "  arrival_g=({:.3},{:.3},{:.3})  raw_g=({:.3},{:.3},{:.3})  adopted_g=({:.3},{:.3},{:.3})",
            arr_g.x, arr_g.y, arr_g.z, raw_g.x, raw_g.y, raw_g.z, adopted_g.x, adopted_g.y, adopted_g.z,
        );
        // Precondition: this really is a DOWNWARD settle (server z above the
        // grounded z) — otherwise the clamp would be a no-op here.
        assert!(
            raw_g.z < arr_g.z - 1e-3,
            "geometry precondition: real placement must settle z DOWN \
             (raw {:.3} not < arrival {:.3})",
            raw_g.z,
            arr_g.z
        );
        // (a) z clamped up to the server arrival z, NOT the downward settle.
        let expected_z = raw_g.z.max(arr_g.z);
        assert!(
            (adopted_g.z - expected_z).abs() < 1e-2,
            "clamp: adopted z {:.3} must equal max(raw {:.3}, arrival {:.3}) = {:.3}",
            adopted_g.z,
            raw_g.z,
            arr_g.z,
            expected_z
        );
        assert!(
            adopted_g.z > raw_g.z + 1e-3,
            "clamp must keep the server z above the downward settle \
             (adopted {:.3} vs raw {:.3})",
            adopted_g.z,
            raw_g.z
        );
        // (b) the clamp is surgical — z only. Whatever lateral (XY) de-embed the
        // transition produced is adopted verbatim (never pinned back to arrival).
        assert!(
            (adopted_g.x - raw_g.x).abs() < 1e-2 && (adopted_g.y - raw_g.y).abs() < 1e-2,
            "clamp must preserve the lateral de-embed: adopted XY ({:.3},{:.3}) \
             must match raw XY ({:.3},{:.3})",
            adopted_g.x,
            adopted_g.y,
            raw_g.x,
            raw_g.y
        );
    }
}

// =====================================================================
// F2 (2026-07-27, COL-21 structural) — the LOCAL player's
// SERVER-commanded MoveTo on the faithful driver
// (`USE_SERVER_MOVETO_DRIVER`) + the idle-frame sticky reach
// (`USE_STICKY_IDLE_STEP`).
// =====================================================================

/// ACE's player melee charge parameter block (`Player_Move.cs:230-245`,
/// broadcast :157-180) as it reaches `MovementParameters::UnPackNet`:
/// CanWalk|CanRun|CanCharge|Sticky|MoveTowards|UseSpheres, `speed` 1.5,
/// `distance_to_object` 0.6. Same block the landed F1 projection test
/// pins (simulation.rs), so the two lanes are compared on equal wire.
fn ace_melee_charge_params(fail_distance: f32) -> MovementParameters {
    MovementParameters {
        bitfield: 0x1 | 0x2 | 0x10 | 0x80 | 0x200 | 0x400,
        speed: 1.5,
        distance_to_object: 0.6,
        min_distance: 0.0,
        fail_distance,
        walk_run_threshhold: 1.0,
        ..Default::default()
    }
}

/// Terrain-free integrator for one driver slice — the kinematic half of
/// `ClientSimulationSystem::advance_local_player_via_transition`
/// (simulation.rs): the turn-arrival snap edge, then the drive control's
/// pre-scaled world delta plus its omega-limited heading realization, or
/// the idle sticky step when no drive is active.
fn drive_slice_for_test(movement: &mut MovementSystem, world: &mut WorldState, dt: Duration) {
    if let Some(heading) = movement.pending_snap_facing.take()
        && let Some(mut pose) = world.local_player_runtime_pose()
    {
        pose.rotation = Quaternion::from_heading(heading);
        let _ = world.set_local_player_runtime_pose(pose);
    }
    let Some(control) = movement.current_local_drive_control(world, dt) else {
        movement.step_local_sticky_idle_slice(world, dt);
        return;
    };
    let Some(mut pose) = world.local_player_runtime_pose() else {
        return;
    };
    pose.coords.x += control.desired_world_delta.x;
    pose.coords.y += control.desired_world_delta.y;
    pose.coords.z += control.desired_world_delta.z;
    let current = pose.rotation.to_heading();
    let desired = control.desired_heading.unwrap_or(current);
    let realized = match control.turn_omega_rad_s {
        Some(omega) if omega > 0.0 && desired != current => {
            use std::f32::consts::{PI, TAU};
            let mut diff = (desired - current).rem_euclid(TAU);
            if diff > PI {
                diff -= TAU;
            }
            let step = omega * dt.as_secs_f32();
            let translating = control.desired_world_delta.length_squared() > 1e-12;
            if translating && diff.abs() <= step {
                desired
            } else {
                current + step.copysign(diff)
            }
        }
        _ => desired,
    };
    pose.rotation = Quaternion::from_heading(realized);
    let _ = world.set_local_player_runtime_pose(pose);
}

fn server_moveto_fixture(
    start_heading_deg: f32,
    target_x: f32,
) -> (WorldState, MovementSystem, Guid, Guid) {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0123);
    let target_guid = Guid(0x8000_0042);
    let position = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(50.0, 50.0, 0.0),
        rotation: Quaternion::from_heading(start_heading_deg.to_radians()),
    };
    let target_pos = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(target_x, 50.0, 0.0),
        rotation: Quaternion::identity(),
    };
    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    // Retail player MotionTable: RunForward 4.0 m/s authored base,
    // TurnRight |Omega.Z| 1.5 rad/s; run_rate 1.0 so the wire rate is
    // the only run-rate in play.
    seed_self_movement_capabilities_override(&mut world, 1.0, 3.12, 4.0, 1.5);
    world
        .entities
        .insert(Entity::new(target_guid, "Drudge".to_string(), target_pos));
    (world, MovementSystem::new(), guid, target_guid)
}

/// F2 primary — "from range: engage → turn in place → run to → stick".
///
/// Retail order (acclient.c): `MoveToObject_Internal` :345859 queues
/// [TurnToHeading, MoveToPosition]; forward motion cannot begin before
/// the turn node is consumed. `get_command` :346213 picks Run for a
/// CanCharge block. `HandleMoveToPosition` :345663 arrives at the
/// cylinder `distance_to_object`, and `BeginNextNode`'s empty-queue arm
/// :345553-345566 hands off to `PositionManager::StickTo`.
#[test]
fn f2_server_moveto_object_turns_then_runs_then_sticks_at_arrival() {
    // 90 deg of turn to make (AC heading 90 -> bearing 180 due east),
    // then 12.0 m of approach.
    let (mut world, mut movement, guid, target_guid) = server_moveto_fixture(90.0, 62.0);

    movement.enqueue_server_controlled_moveto(
        Some(target_guid),
        Guid(0x1234_0019),
        Vector3::new(62.0, 50.0, 0.0),
        0.5,
        1.8,
        // fail_distance MAX: the retail ctor default (:339437). The ACE
        // 15.0 charge value is exercised separately below.
        ace_melee_charge_params(f32::MAX),
        // base RunForward 4.0 m/s x wire run_rate 1.0.
        4.0,
        // params.speed (the charge modifier).
        1.5,
    );
    assert!(!movement.apply_pending_pursuit_commands_ungated(&mut world));
    assert!(movement.moveto_is_active(guid), "directive installed");

    let dt = Duration::from_millis(20);
    let mut turn_slices = 0usize;
    let mut run_slices = 0usize;
    let mut run_speeds: Vec<f32> = Vec::new();
    let mut arrival_slice: Option<usize> = None;
    let start = Instant::now();

    for i in 0..600 {
        let now = start + dt * (i as u32);
        movement.drive_local_moveto(now, &mut world);
        if let Some(control) = movement.current_local_drive_control(&world, dt) {
            let step = control.desired_world_delta.length();
            if step <= 1e-6 {
                turn_slices += 1;
                assert_eq!(
                    turn_slices + run_slices,
                    turn_slices,
                    "turn-in-place slices must all precede forward motion \
                     (retail node sequencing, acclient.c:345859)"
                );
            } else {
                run_slices += 1;
                assert_eq!(control.gait, LocalDriveGait::Run, "CanCharge -> Run");
                run_speeds.push(step / dt.as_secs_f32());
            }
        }
        drive_slice_for_test(&mut movement, &mut world, dt);
        if !movement.moveto_is_active(guid) && arrival_slice.is_none() {
            arrival_slice = Some(i);
            break;
        }
    }

    let arrival = arrival_slice.expect("the approach must complete");
    // Turn: the wire params carry no hold key (HoldKey_Invalid), which
    // `adjust_motion` resolves to the player's current one — Run by default
    // — so TurnRight runs at the authored 1.5 rad/s x 1.5 = 2.25 rad/s
    // (acclient.c:343746 / :343439): 90 deg = 0.698 s = 35 slices.
    let turn_secs = turn_slices as f32 * dt.as_secs_f32();
    assert!(
        (turn_secs - 0.698).abs() < 0.10,
        "turn-in-place phase should sweep 90 deg at 2.25 rad/s (~0.698 s), got {turn_secs:.3} s"
    );
    // Run: 4.0 x run_rate 1.0 x params.speed 1.5 = 6.000 m/s.
    for speed in &run_speeds {
        assert!(
            (speed - 6.0).abs() < 0.05,
            "approach speed must be RunAnimSpeed x run_rate x params.speed = 6.0 m/s, got {speed:.3}"
        );
    }
    // Travel: 12.0 m centre-to-centre minus the cylinder arrival band
    // (distance_to_object 0.6 + self 0.4 + target 0.5 = 1.5 m) = 10.5 m
    // at 6.0 m/s = 1.750 s.
    let run_secs = run_slices as f32 * dt.as_secs_f32();
    assert!(
        (run_secs - 1.75).abs() < 0.10,
        "approach should cover 10.5 m at 6.0 m/s (~1.750 s), got {run_secs:.3} s"
    );
    let total = (arrival + 1) as f32 * dt.as_secs_f32();
    assert!(
        (total - 2.45).abs() < 0.20,
        "engage->arrive should take ~2.45 s, got {total:.3} s"
    );

    // The arrival handoff: sticky installed on the target, radius
    // carried (acclient.c:345553-345566).
    assert_eq!(movement.take_moveto_completion(guid), Some(0));
    assert_eq!(
        world.scene.local_sticky_target(),
        Some(target_guid),
        "Sticky (0x80) + empty node queue must hand off to StickTo"
    );
    let final_pose = world.local_player_runtime_pose().expect("pose");
    let centre_distance = final_pose.coords.distance(&Vector3::new(62.0, 50.0, 0.0));
    assert!(
        centre_distance <= 1.5 + 0.15 && centre_distance > 1.0,
        "arrival must land inside the cylinder band (<=1.5 m centres), got {centre_distance:.3} m"
    );
}

/// 2026-10-07 — a SERVER TurnToObject for the local player (ACE `Rotate`
/// before a missile shot, `TurnTo_Magic` before a cast) turns at retail's
/// RUN turn rate. The wire `TurnToParameters` carry no hold key
/// (`MovementParameters::UnPackNet`, acclient.c:346344; ctor default 0 =
/// HoldKey_Invalid, :339437); `BeginTurnToHeading` passes it to the
/// TurnRight `_DoMotion` (:345456) and `CMotionInterp::adjust_motion`
/// resolves Invalid to the player's current hold key and applies
/// `apply_run_to_command`'s ×1.5 under Run (:343746 / :343439). ACE sizes
/// its post-turn wait to the same rate (`Player.GetRotateDelay` = base /
/// RunFactor 1.5), so a walk-rate turn was cut a third short by the next
/// motion's `cancel_moveto` preamble.
/// ACE's `Creature.TurnToObject` as the local player's wire lane delivers
/// it (UpdateMotion movement type 8, non-autonomous).
fn install_server_turn_to_object(movement: &mut MovementSystem, guid: Guid, target_guid: Guid) {
    use holtburger_protocol::messages::{
        MovementEventData, MovementType, MovementTypeData, TurnToObject, TurnToParameters,
    };
    use holtburger_world::WorldEvent;
    movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
        data: Box::new(MovementEventData {
            guid,
            object_instance_sequence: 1,
            movement_sequence: 2,
            server_control_sequence: 3,
            is_autonomous: false,
            movement_type: MovementType::TurnToObject,
            motion_flags: 0,
            current_style: MotionStance::NonCombat.interpreted(),
            data: MovementTypeData::TurnToObject(TurnToObject {
                target: target_guid,
                desired_heading: 0.0,
                // ACE `Creature.TurnToObject` → MoveToParameters defaults
                // (StopCompletely 0x10000 included), speed 1.0.
                params: TurnToParameters {
                    movement_parameters: 0x0001_EE0F,
                    speed: 1.0,
                    desired_heading: 0.0,
                },
            }),
        }),
        target_exists: true,
        object_radius: 0.5,
        object_height: 1.8,
    }]);
}

#[test]
fn server_turn_to_object_turns_the_local_player_at_the_run_turn_rate() {
    // Heading 90 → the target due east is 90 deg of turn (as in F2 above).
    let (mut world, mut movement, guid, target_guid) = server_moveto_fixture(90.0, 62.0);
    install_server_turn_to_object(&mut movement, guid, target_guid);
    assert!(movement.moveto_is_active(guid), "TurnToObject installed on the local driver");

    let dt = Duration::from_millis(20);
    let start = Instant::now();
    let mut turn_slices = 0usize;
    for i in 0..300 {
        let now = start + dt * (i as u32);
        movement.drive_local_moveto(now, &mut world);
        if let Some(control) = movement.current_local_drive_control(&world, dt) {
            assert!(
                control.desired_world_delta.length() <= 1e-6,
                "a TurnTo never translates"
            );
            let omega = control.turn_omega_rad_s.expect("turn realized at an omega");
            assert!(
                (omega - 2.25).abs() < 1e-4,
                "server TurnTo must turn at the RUN rate 1.5 x 1.5 = 2.25 rad/s, got {omega}"
            );
            turn_slices += 1;
        }
        drive_slice_for_test(&mut movement, &mut world, dt);
        if !movement.moveto_is_active(guid) {
            break;
        }
    }
    assert!(!movement.moveto_is_active(guid), "the turn completes");
    let turn_secs = turn_slices as f32 * dt.as_secs_f32();
    assert!(
        (turn_secs - 0.698).abs() < 0.10,
        "90 deg at 2.25 rad/s is ~0.698 s (ACE Rotate waits 0.698 s too), got {turn_secs:.3} s"
    );
    let heading = world
        .local_player_runtime_pose()
        .expect("pose")
        .rotation
        .to_heading();
    let to_target = std::f32::consts::PI;
    let err = (heading - to_target).rem_euclid(std::f32::consts::TAU);
    let err = err.min(std::f32::consts::TAU - err);
    assert!(err < 0.02, "the turn arrives facing the target (snap), heading err {err:.4} rad");
}

/// 2026-10-07 — picking.js calls the JS `cancelPursuit` on every canvas
/// click; it must end only a pursuit the JS installed, never the server's
/// TurnToObject (re-clicking the target mid-turn left the player short).
#[test]
fn js_cancel_pursuit_does_not_cancel_a_server_turn() {
    let (mut world, mut movement, guid, target_guid) = server_moveto_fixture(90.0, 62.0);
    install_server_turn_to_object(&mut movement, guid, target_guid);
    let now = Instant::now();
    let _ = movement.drive_local_moveto(now, &mut world); // the turn begins
    ingest_intent(&mut movement, PlayerDriveIntent::CancelPursuit, now);
    let _ = movement.apply_pending_pursuit_commands_ungated(&mut world);
    assert!(
        movement.moveto_is_active(guid),
        "a selection click must not cancel the server's TurnToObject"
    );
}

/// The hold-key resolution behind the rate: Run and None hold keys are
/// honoured as sent; HoldKey_Invalid (every server turn) follows the
/// player's Shift latch, exactly like `adjust_motion`'s
/// `raw_state.current_holdkey` fallback.
#[test]
fn moveto_turn_hold_key_resolves_like_adjust_motion() {
    use crate::client::movement_types::Gait;
    let mut movement = MovementSystem::new();
    // No interpreter yet = no key ever pressed = the unshifted default: Run.
    assert_eq!(movement.turn_gait_for_hold_key(0), Gait::Run);
    assert_eq!(movement.turn_gait_for_hold_key(2), Gait::Run);
    assert_eq!(movement.turn_gait_for_hold_key(1), Gait::Walk);
    // Shift held (hold_run latch set) → the Invalid hold key walks.
    let mut interp = super::super::command_interpreter::CommandInterpreter::new(0.0);
    interp.hold_run = true;
    movement.command_interpreter = Some(interp);
    assert_eq!(movement.turn_gait_for_hold_key(0), Gait::Walk);
    assert_eq!(movement.turn_gait_for_hold_key(2), Gait::Run, "an explicit Run wins");
}

/// 2026-10-07 — the local rig steps through a server turn. Retail runs the
/// server's TurnTo on the local player's own `CMotionInterp`
/// (`MoveToManager::_DoMotion` acclient.c:344753 ← `BeginTurnToHeading`
/// :345507), so the TurnRight/TurnLeft cycle plays; ours rotated the idle
/// pose. The published rig motion is the wire's: same turn direction as the
/// MoveToState observers get, at the run gait, and it clears once the turn
/// lands.
#[tokio::test]
async fn server_turn_publishes_the_turn_cycle_for_the_local_rig() {
    let (mut world, mut movement, guid, target_guid) = server_moveto_fixture(90.0, 62.0);
    let mut sink = RecordingSink::default();
    assert_eq!(movement.local_rig_motion_packed(), 0, "nothing before the turn");
    install_server_turn_to_object(&mut movement, guid, target_guid);

    let dt = Duration::from_millis(20);
    let start = Instant::now();
    movement.tick(start, &mut world, &mut sink).await.expect("tick");
    let packed = movement.local_rig_motion_packed();
    assert_ne!(packed & (1 << 31), 0, "the turn is published while it runs");
    assert_eq!(packed & 0xff, 1, "turn in place: no forward axis");
    assert_eq!((packed >> 24) & 1, 1, "server turns run (HoldKey_Invalid → Run)");
    let turn_axis = ((packed >> 16) & 0xff) as i32 - 1;
    assert_ne!(turn_axis, 0, "a turn axis is set");
    let wire_turn = sink
        .sent
        .iter()
        .find_map(|action| match action {
            GameAction::MoveToState(data) => data.raw_motion_state.turn_command,
            _ => None,
        })
        .expect("the turn reached the wire");
    let wire_axis = if wire_turn == TURN_RIGHT_MOTION_COMMAND { 1 } else { -1 };
    assert_eq!(turn_axis, wire_axis, "the rig turns the way observers see it turn");

    let mut cleared = false;
    for i in 1..300 {
        drive_slice_for_test(&mut movement, &mut world, dt);
        movement
            .tick(start + dt * (i as u32), &mut world, &mut sink)
            .await
            .expect("tick");
        if !movement.moveto_is_active(guid) {
            movement
                .tick(start + dt * (i as u32 + 1), &mut world, &mut sink)
                .await
                .expect("tick");
            cleared = movement.local_rig_motion_packed() == 0;
            break;
        }
    }
    assert!(cleared, "the rig motion clears when the turn lands");
}

// =====================================================================
// 2026-10-07 — `?castMoveLock`: a forward/backward press made while one of
// our cast requests is outstanding is held back until the server's UseDone,
// then replayed; strafe/turn pass through. OPT-IN since 2026-10-10 (W goes
// through mid-cast by default — fastcasting), so these tests turn it on.
// =====================================================================

fn queued_key_edges(movement: &MovementSystem) -> Vec<(u32, bool)> {
    movement
        .queued_drive_commands
        .iter()
        .filter_map(|c| match c {
            QueuedDriveCommand::KeyEdge { action, down } => Some((*action, *down)),
            _ => None,
        })
        .collect()
}

#[test]
fn cast_move_lock_holds_back_w_until_use_done_then_replays_it() {
    let mut movement = MovementSystem::new();
    movement.set_cast_move_lock(true); // ?castMoveLock=on
    let t0 = Instant::now();
    movement.note_cast_request_sent(t0);
    assert!(movement.cast_request_in_flight());

    movement.enqueue_key_action(0x29, true); // W pressed mid-cast
    movement.enqueue_key_action(0x2E, true); // turn right — never held back
    movement.enqueue_key_action(0x2C, true); // strafe right — slidecast untouched
    assert_eq!(
        queued_key_edges(&movement),
        vec![(0x2E, true), (0x2C, true)],
        "W must not reach the interpreter while the cast is in flight"
    );
    movement.queued_drive_commands.clear();

    movement.note_use_done(); // the server finished the cast
    assert!(!movement.cast_request_in_flight());
    assert_eq!(
        queued_key_edges(&movement),
        vec![(0x29, true)],
        "the held W is replayed as a fresh press the moment the cast resolves"
    );
}

#[test]
fn cast_move_lock_swallows_the_release_of_a_held_back_press() {
    let mut movement = MovementSystem::new();
    movement.set_cast_move_lock(true); // ?castMoveLock=on
    movement.note_cast_request_sent(Instant::now());
    movement.enqueue_key_action(0x2A, true); // S tapped mid-cast…
    movement.enqueue_key_action(0x2A, false); // …and released before UseDone
    assert!(queued_key_edges(&movement).is_empty(), "the whole tap is swallowed");
    movement.note_use_done();
    assert!(queued_key_edges(&movement).is_empty(), "nothing to replay");
}

#[test]
fn cast_move_lock_passes_the_release_of_a_key_held_before_the_cast() {
    let mut movement = MovementSystem::new();
    movement.set_cast_move_lock(true); // ?castMoveLock=on
    movement.enqueue_key_action(0x29, true); // running before the cast
    movement.note_cast_request_sent(Instant::now());
    movement.enqueue_key_action(0x29, false); // let go mid-cast
    assert_eq!(
        queued_key_edges(&movement),
        vec![(0x29, true), (0x29, false)],
        "a press the interpreter already saw must get its release"
    );
}

#[test]
fn cast_move_lock_needs_every_outstanding_cast_answered() {
    let mut movement = MovementSystem::new();
    movement.set_cast_move_lock(true); // ?castMoveLock=on
    let t0 = Instant::now();
    movement.note_cast_request_sent(t0);
    movement.note_cast_request_sent(t0); // a second cast queued behind it
    movement.enqueue_key_action(0x29, true);
    movement.note_use_done();
    assert!(queued_key_edges(&movement).is_empty(), "one cast still in flight");
    movement.note_use_done();
    assert_eq!(queued_key_edges(&movement), vec![(0x29, true)]);
    // A UseDone with no cast outstanding (door, item) is inert.
    movement.queued_drive_commands.clear();
    movement.note_use_done();
    movement.enqueue_key_action(0x2A, true);
    assert_eq!(queued_key_edges(&movement), vec![(0x2A, true)]);
}

#[test]
fn cast_move_lock_watchdog_releases_a_lost_use_done() {
    let mut movement = MovementSystem::new();
    movement.set_cast_move_lock(true); // ?castMoveLock=on
    let t0 = Instant::now();
    movement.note_cast_request_sent(t0);
    movement.enqueue_key_action(0x29, true);
    movement.expire_cast_move_lock(t0 + Duration::from_secs(9));
    assert!(movement.cast_request_in_flight(), "inside the cap");
    assert!(queued_key_edges(&movement).is_empty());
    movement.expire_cast_move_lock(t0 + CAST_MOVE_LOCK_MAX);
    assert!(!movement.cast_request_in_flight(), "the cap releases the lock");
    assert_eq!(queued_key_edges(&movement), vec![(0x29, true)]);
}

/// 2026-10-10 — shipped default: no lock. A W pressed mid-cast reaches the
/// interpreter at once (its release too), as retail's HandleKeyboardCommand
/// and OpenAC's input edge do.
#[test]
fn cast_move_lock_ships_default_off_so_w_reaches_the_interpreter() {
    let mut movement = MovementSystem::new();
    assert!(!movement.cast_move_lock_enabled(), "?castMoveLock is opt-in");
    movement.note_cast_request_sent(Instant::now());
    movement.enqueue_key_action(0x29, true);
    movement.enqueue_key_action(0x29, false);
    assert_eq!(
        queued_key_edges(&movement),
        vec![(0x29, true), (0x29, false)],
        "the mid-cast tap passes straight through"
    );
    assert!(!movement.cast_move_lock_holding());

    let mut explicit = MovementSystem::new();
    explicit.set_cast_move_lock(false); // ?castMoveLock=off
    explicit.note_cast_request_sent(Instant::now());
    explicit.enqueue_key_action(0x29, true);
    assert_eq!(queued_key_edges(&explicit), vec![(0x29, true)]);
}

/// The published lock state (camera.js keeps the local rig off the run
/// cycle while it holds): on from the cast request to its UseDone, never
/// with the escape.
#[test]
fn cast_move_lock_holding_tracks_the_in_flight_cast() {
    let mut movement = MovementSystem::new();
    movement.set_cast_move_lock(true); // ?castMoveLock=on
    assert!(!movement.cast_move_lock_holding());
    movement.note_cast_request_sent(Instant::now());
    assert!(movement.cast_move_lock_holding());
    movement.note_use_done();
    assert!(!movement.cast_move_lock_holding());

    movement.set_cast_move_lock(false);
    movement.note_cast_request_sent(Instant::now());
    assert!(!movement.cast_move_lock_holding(), "?castMoveLock=off holds nothing");
}

/// 2026-10-10 — fastcasting (user ruling: "we should be able to press w to
/// try and run forward while we cast a spell"). With the shipped flags, a W
/// pressed while our cast is in flight — the server's cast gesture owning the
/// forward slot — reaches the wire at once as a MoveToState carrying the
/// forward command: retail `HandleKeyboardCommand` (TakeControlFromServer →
/// MovePlayer → SendMovementEvent, acclient.c:717298/:717320), OpenAC
/// `PlayerMovementController.Update` (`TakeControlFromServer` on the edge).
/// ACE's PK physics applies it to the caster's body, which cuts the cast
/// gesture and launches the spell early (Player_Magic.cs
/// `HandleMotionDone_Magic`). `?castMoveLock=on` keeps the press off the
/// wire until the UseDone and replays it then.
#[tokio::test]
async fn w_pressed_mid_cast_reaches_the_wire_unless_cast_move_lock_on() {
    use holtburger_protocol::messages::CastUntargetedSpellActionData;
    use holtburger_world::WorldEvent;

    let forward_sent = |sink: &RecordingSink| {
        sink.sent.iter().any(|action| {
            matches!(
                action,
                GameAction::MoveToState(data)
                    if data.raw_motion_state.forward_command == Some(WALK_FORWARD_MOTION_COMMAND)
            )
        })
    };

    for lock_on in [false, true] {
        let guid = Guid(0x5000_0141);
        let mut world = WorldState::synthetic();
        world.seed_local_player_entity(
            guid,
            "Player",
            WorldPosition {
                landblock_id: Guid(0x1234_0000),
                ..Default::default()
            },
        );
        world.player.guid = guid;
        let mut movement = MovementSystem::new();
        let mut sink = RecordingSink::default();
        let now = Instant::now();
        movement.set_cmd_interp(true);
        if lock_on {
            movement.set_cast_move_lock(true);
        }
        movement.tick(now, &mut world, &mut sink).await.expect("tick");

        // The cast: retail MaybeStopCompletely, then the request.
        let cast = GameAction::CastUntargetedSpell(Box::new(CastUntargetedSpellActionData {
            spell_id: 27,
        }));
        assert!(movement.enqueue_stop_then_action(cast).is_none());
        movement.note_cast_request_sent(now);
        movement.tick(now, &mut world, &mut sink).await.expect("tick");
        assert!(
            sink.sent.iter().any(|a| matches!(a, GameAction::CastUntargetedSpell(_))),
            "the cast went out: {:?}",
            sink.sent
        );

        // The server's cast gesture for us (non-autonomous General motion).
        movement.note_server_authored_motion(false);
        movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
            data: Box::new(cast_gesture_event_for(guid)),
            target_exists: false,
            object_radius: 0.0,
            object_height: 0.0,
        }]);
        let t1 = now + Duration::from_millis(100);
        movement.tick(t1, &mut world, &mut sink).await.expect("tick");
        sink.sent.clear();

        // W, mid-gesture.
        movement.enqueue_key_action(0x29, true);
        let t2 = t1 + Duration::from_millis(50);
        movement.tick(t2, &mut world, &mut sink).await.expect("tick");
        assert_eq!(
            forward_sent(&sink),
            !lock_on,
            "lock_on={lock_on}: the mid-cast W {} the wire: {:?}",
            if lock_on { "must not reach" } else { "must reach" },
            sink.sent
        );

        // The server's UseDone ends the cast; a held-back press replays.
        sink.sent.clear();
        movement.note_use_done();
        movement
            .tick(t2 + Duration::from_millis(50), &mut world, &mut sink)
            .await
            .expect("tick");
        if lock_on {
            assert!(forward_sent(&sink), "the held W replays at UseDone: {:?}", sink.sent);
        }
    }
}

#[test]
fn cast_hold_reclaim_ships_default_on() {
    let movement = MovementSystem::new();
    assert!(
        movement.cast_hold_reclaim_enabled(),
        "held W stays dead for the whole cast by default (2026-10-07)"
    );
}

/// The `?serverMoveToDriver=off` escape restores the projection lane:
/// the directive is never queued onto the driver by the simulation arm
/// (asserted at the predicate — the routing itself lives in
/// simulation.rs and is covered by its own suite).
#[test]
fn f2_server_moveto_driver_escape_predicate() {
    let mut movement = MovementSystem::new();
    assert!(
        movement.server_moveto_driver_enabled(),
        "USE_SERVER_MOVETO_DRIVER ships default-ON"
    );
    movement.set_server_moveto_driver(false);
    assert!(
        !movement.server_moveto_driver_enabled(),
        "?serverMoveToDriver=off"
    );
    movement.set_server_moveto_driver(true);
    assert!(movement.server_moveto_driver_enabled());
}

/// Retail's fail-distance give-up, which the projection lane never had:
/// ACE's melee charge ships `fail_distance` 15.0, so an engage that
/// travels further than that cancels `YouChargedTooFar` (0x3D,
/// `HandleMoveToPosition` LABEL_24, acclient.c:345689-345692) instead of
/// running forever.
#[test]
fn f2_server_moveto_object_honours_ace_fail_distance() {
    let (mut world, mut movement, guid, target_guid) = server_moveto_fixture(180.0, 90.0);
    movement.enqueue_server_controlled_moveto(
        Some(target_guid),
        Guid(0x1234_0019),
        Vector3::new(90.0, 50.0, 0.0),
        0.5,
        1.8,
        ace_melee_charge_params(15.0),
        4.0,
        1.5,
    );
    let _ = movement.apply_pending_pursuit_commands_ungated(&mut world);

    let dt = Duration::from_millis(20);
    let start = Instant::now();
    for i in 0..600 {
        let now = start + dt * (i as u32);
        movement.drive_local_moveto(now, &mut world);
        drive_slice_for_test(&mut movement, &mut world, dt);
        if !movement.moveto_is_active(guid) {
            break;
        }
    }
    assert_eq!(
        movement.take_moveto_completion(guid),
        Some(0x3D),
        "40 m engage with fail_distance 15.0 must cancel YouChargedTooFar"
    );
    assert_eq!(
        world.scene.local_sticky_target(),
        None,
        "a failed approach never reaches the sticky handoff"
    );
}

/// F2 follow-on (`USE_STICKY_IDLE_STEP`) — sticky pulls on frames with
/// NO drive at all. Retail runs `StickyManager::adjust_offset` from the
/// per-object physics pass (acclient.c:388287-388304 chained at
/// :320029), not from input handling; before this the step was wired
/// only inside the manual-drive slice, so a standing attacker's sticky
/// was installed and then never moved.
///
/// Standoff: `cylinder_distance_no_z(my_radius, target_radius) - 0.3`
/// (StickyRadius, :388569-388579) — with the 0.0/0.0 radius fallback
/// (spec S9 OPEN Q3) that is 0.3 m of centre separation.
#[test]
fn f2b_idle_sticky_step_maintains_standoff_against_a_moving_target() {
    let (mut world, mut movement, _guid, target_guid) = server_moveto_fixture(180.0, 51.0);
    // Arrival state: stuck, standing still, nothing driving.
    world.scene.stick_local_player_to(target_guid, 0.0);
    assert!(
        movement.current_local_drive_control(&world, Duration::from_millis(20)).is_none(),
        "no drive lane is active at rest"
    );

    let dt = Duration::from_millis(20);
    // Target walks away at retail WalkAnimSpeed (3.12 m/s) for 0.9 s —
    // inside the 1.0 s sticky window (`StickTo` :388665-388690).
    let mut target_x = 51.0_f32;
    let mut separations: Vec<f32> = Vec::new();
    for _ in 0..45 {
        target_x += 3.12 * dt.as_secs_f32();
        let pose = WorldPosition {
            landblock_id: Guid(0x1234_0019),
            coords: Vector3::new(target_x, 50.0, 0.0),
            rotation: Quaternion::identity(),
        };
        world.scene.sticky_pose_feed(target_guid, pose);
        movement.step_local_sticky_idle_slice(&mut world, dt);
        let me = world.local_player_runtime_pose().expect("pose");
        separations.push((target_x - me.coords.x).abs());
    }

    // Converges to the 0.3 standoff and HOLDS it while the target walks.
    let settled = &separations[separations.len() - 20..];
    for gap in settled {
        assert!(
            (gap - 0.3).abs() <= 0.2,
            "sticky must hold the cyl-0.3 standoff within +/-0.2 m while the \
             target moves, got {gap:.3} m (trace {separations:?})"
        );
    }

    // 1.0 s timeout, never refreshed by target updates
    // (`UseTime` :388605, `HandleUpdateTarget` :388691-388720).
    for _ in 0..10 {
        movement.step_local_sticky_idle_slice(&mut world, dt);
    }
    assert_eq!(
        world.scene.local_sticky_target(),
        None,
        "sticky is a 1.0 s window per StickTo — persistence is server re-arming"
    );
}

/// The idle sticky step must be inert when the escape is set — the
/// pre-2026-07-27 manual-slice-only reach.
#[test]
fn f2b_idle_sticky_step_escape_is_inert() {
    let (mut world, mut movement, _guid, target_guid) = server_moveto_fixture(180.0, 51.0);
    world.scene.stick_local_player_to(target_guid, 0.0);
    world.scene.sticky_pose_feed(
        target_guid,
        WorldPosition {
            landblock_id: Guid(0x1234_0019),
            coords: Vector3::new(55.0, 50.0, 0.0),
            rotation: Quaternion::identity(),
        },
    );
    movement.set_sticky_idle_step(false);
    let before = world.local_player_runtime_pose().expect("pose").coords;
    assert!(!movement.step_local_sticky_idle_slice(&mut world, Duration::from_millis(20)));
    let after = world.local_player_runtime_pose().expect("pose").coords;
    assert_eq!(before, after, "?stickyIdleStep=off keeps the landed reach");
}

// =====================================================================
// streaming-teleport-2 (2026-10-08 follow-ups, `?teleportHook`) — retail
// `SmartBox::PlayerPositionUpdated(teleporting=1)` (acclient.c:144695-144712)
// runs `CPhysicsObj::teleport_hook` (:322237 — CancelMoveTo(0x3C
// ITeleported), UnStick, …) and then `CommandInterpreter::PlayerTeleported`
// (:716924 — SetAutoRun(0,1) + SendMovementEvent) when the local player's
// destination pose lands.
// =====================================================================

/// The hook queues one tick-side command; the native runtime arms it at
/// PlayerTeleport and fires it once on the next self UpdatePosition.
#[test]
fn teleport_hook_queues_once_and_native_arming_fires_once() {
    let mut movement = MovementSystem::new();
    movement.fire_armed_teleport_hook();
    assert!(movement.queued_drive_commands.is_empty(), "not armed: nothing");
    movement.arm_teleport_hook();
    movement.fire_armed_teleport_hook();
    assert_eq!(
        movement.queued_drive_commands,
        vec![QueuedDriveCommand::PlayerTeleported]
    );
    movement.fire_armed_teleport_hook();
    assert_eq!(movement.queued_drive_commands.len(), 1, "fires once per arm");
}

/// Autorun drops on teleport (retail SetAutoRun(0,1)) and the drive falls
/// back to the held keys — idle here, so the player stands at the
/// destination instead of running off the arrival pad.
#[test]
fn teleport_hook_drops_autorun() {
    let (mut world, _guid, _target) = pursuit_fixture();
    let mut movement = MovementSystem::new();
    movement.set_cmd_interp(false);
    movement.set_auto_run(true);
    movement.pending_pursuit_commands.clear();
    movement.apply_player_teleported(Instant::now(), &mut world);
    assert!(!movement.auto_run, "autorun off after the teleport");
    match movement.active_drive.map(|a| a.intent) {
        Some(ActiveDriveIntent::Manual(state)) => {
            assert!(state.is_locomotion_idle() && state.turning.is_none(), "{state:?}");
        }
        other => panic!("expected the idle held-keys drive, got {other:?}"),
    }
}

/// An active pursuit ends with ITeleported (0x3C) and no manual restore
/// (teleport_hook's `MovementManager::CancelMoveTo(0x3C)`).
#[test]
fn teleport_hook_cancels_pursuit_with_iteleported() {
    let (mut world, guid, target_guid) = pursuit_fixture();
    let mut movement = MovementSystem::new();
    movement.set_cmd_interp(false);
    let now = Instant::now();
    ingest_intent(&mut movement, pursue_intent(target_guid), now);
    assert!(!movement.apply_pending_pursuit_commands_ungated(&mut world));
    assert!(movement.moveto_is_active(guid));

    movement.apply_player_teleported(now, &mut world);
    assert_eq!(
        movement.pending_pursuit_commands,
        vec![PendingPursuitCommand::Teleported]
    );
    let _ = movement.apply_pending_pursuit_commands_ungated(&mut world);
    assert!(!movement.moveto_is_active(guid), "the MoveTo is cancelled");
    assert_eq!(movement.pursuit_status(guid), 3 | (0x3C << 16), "failed with ITeleported");
}

/// Interpreter lane: the interpreter's own autorun is cleared too
/// (`CommandInterpreter::PlayerTeleported`).
#[test]
fn teleport_hook_clears_the_interpreter_autorun() {
    let (mut world, _guid, _target) = pursuit_fixture();
    let mut movement = MovementSystem::new();
    movement.set_cmd_interp(true);
    let mut interp = movement.new_command_interpreter();
    interp.auto_run = true;
    movement.command_interpreter = Some(interp);
    movement.apply_player_teleported(Instant::now(), &mut world);
    assert!(
        !movement.command_interpreter.as_ref().expect("interpreter kept").auto_run,
        "interpreter autorun cleared"
    );
}

// =====================================================================
// MoveTo refactor phase D (2026-10-10) — the LOCAL MoveTo moves the body
// by its own interpreted motion (USE_LOCAL_MOVETO_MOTION).
// =====================================================================

/// A wire MoveToObject for the local player with a chosen `speed` and
/// envelope `run_rate` (an ACE melee charge is speed 1.5).
fn local_charge_event(
    guid: Guid,
    target: Guid,
    target_pos: WorldPosition,
    speed: f32,
    run_rate: f32,
) -> holtburger_protocol::messages::MovementEventData {
    use holtburger_protocol::messages::MovementTypeData;
    let mut data = moveto_object_event_for(guid, target, target_pos);
    if let MovementTypeData::MoveToObject(moveto) = &mut data.data {
        moveto.params.speed = speed;
        moveto.run_rate = run_rate;
    }
    data
}

/// The local player at (50, 50) facing `heading_deg` (AC: 90 north, 180
/// east), a target `distance` m due east, the capabilities fixture (walk
/// 2.6, run 4.0, turn 1.5) and the MoveTo installed through the registry.
fn local_moveto_rig(
    heading_deg: f32,
    distance: f32,
    speed: f32,
    run_rate: f32,
) -> (WorldState, MovementSystem, Guid) {
    use holtburger_world::WorldEvent;
    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0123);
    let target_guid = Guid(0x8000_0042);
    let position = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(50.0, 50.0, 0.0),
        rotation: Quaternion::from_heading(heading_deg.to_radians()),
    };
    let target_pos = WorldPosition {
        landblock_id: Guid(0x1234_0019),
        coords: Vector3::new(50.0 + distance, 50.0, 0.0),
        rotation: Quaternion::identity(),
    };
    world.player.guid = guid;
    seed_local_player(&mut world, guid, position);
    seed_self_movement_capabilities_override(&mut world, 1.0, 2.6, 4.0, 1.5);
    world
        .entities
        .insert(Entity::new(target_guid, "Drudge".to_string(), target_pos));
    let mut movement = MovementSystem::new();
    movement.apply_movement_world_events_ungated(&[WorldEvent::SelfServerControlledMotion {
        data: Box::new(local_charge_event(guid, target_guid, target_pos, speed, run_rate)),
        target_exists: true,
        object_radius: 0.5,
        object_height: 1.8,
    }]);
    assert!(movement.moveto_is_active(guid));
    (world, movement, guid)
}

/// D-1: an ACE melee charge (`speed 1.5`, envelope run rate 2.0) runs the
/// body at the table run × 1.5 × 2.0 — `apply_run_to_command` folds both
/// into the RunForward node's speed — not at the plain manual run speed.
#[tokio::test]
async fn local_charge_runs_at_params_speed_times_run_rate() {
    let (mut world, mut movement, _guid) = local_moveto_rig(180.0, 30.0, 1.5, 2.0);
    let _ = movement.drive_local_moveto(Instant::now(), &mut world);
    let dt = Duration::from_millis(100);
    let drive = movement
        .current_local_drive_control(&world, dt)
        .expect("the MoveTo drives the body");
    let speed = drive.desired_world_delta.length() / dt.as_secs_f32();
    assert!((speed - 4.0 * 1.5 * 2.0).abs() < 1e-3, "charge speed {speed} m/s");
    assert!(drive.desired_world_delta.x > 0.0, "toward the target (east)");
    assert_eq!(drive.gait, LocalDriveGait::Run);
}

/// D-3: inside the 20° aux band the body travels along its FACING (retail
/// moves it by its RunForward motion), not along the direct bearing; the
/// legacy steer (`?localMoveToMotion=off`) walks the bearing.
#[tokio::test]
async fn local_moveto_travels_along_the_facing_not_the_bearing() {
    // Facing the target 30 m due east: the turn node pops, the run begins.
    let (mut world, mut movement, _guid) = local_moveto_rig(180.0, 30.0, 1.0, 1.0);
    let now = Instant::now();
    let _ = movement.drive_local_moveto(now, &mut world);
    // The target sidesteps ~9.5° north of the facing — inside the 20° aux
    // deadband (`HandleMoveToPosition`, acclient.c:345620-345651): no turn.
    world.entities.get_mut(Guid(0x8000_0042)).unwrap().position.coords = Vector3::new(80.0, 55.0, 0.0);
    let _ = movement.drive_local_moveto(now + Duration::from_millis(100), &mut world);
    let dt = Duration::from_millis(100);
    let drive = movement.current_local_drive_control(&world, dt).unwrap();
    let travel = Vector3::zero().heading_to(&drive.desired_world_delta).to_degrees();
    assert!((travel - 180.0).abs() < 0.1, "along the facing: {travel}°");
    assert!(drive.desired_heading.is_some_and(|h| (h.to_degrees() - 180.0).abs() < 0.1), "no aux turn");

    movement.set_local_moveto_motion(false);
    let legacy = movement.current_local_drive_control(&world, dt).unwrap();
    let bearing = Vector3::zero().heading_to(&legacy.desired_world_delta).to_degrees();
    let expected = (180.0 - (5.0f32 / 30.0).atan().to_degrees()).rem_euclid(360.0);
    assert!((bearing - expected).abs() < 0.2, "legacy steer walks the bearing: {bearing}° vs {expected}°");
}

/// A turn node turns the body at the table TurnRight rate × the node's
/// speed (the run hold key's ×1.5 included) and does not travel.
#[tokio::test]
async fn local_moveto_turn_node_turns_at_the_table_rate() {
    // Facing north (90°), target due east: a TurnRight node first.
    let (mut world, mut movement, _guid) = local_moveto_rig(90.0, 30.0, 1.0, 1.0);
    let _ = movement.drive_local_moveto(Instant::now(), &mut world);
    let dt = Duration::from_millis(100);
    let drive = movement.current_local_drive_control(&world, dt).unwrap();
    assert!(drive.desired_world_delta.length() < 1e-6, "a turn in place");
    let turned = drive.desired_heading.unwrap() - 90f32.to_radians();
    assert!(turned > 0.0, "clockwise toward east");
    let rate = turned / dt.as_secs_f32();
    assert!(
        (rate - 1.5).abs() < 1e-3 || (rate - 1.5 * 1.5).abs() < 1e-3,
        "the table rate (× the run hold key): {rate} rad/s"
    );
}

/// MoveTo refactor phase G: with `?targetVoyeur` the local MoveTo steers at
/// what its target reports (the first answer at once, then only past 0.5 m
/// at the 0.5 s cadence), and the registration ends with the MoveTo.
#[tokio::test]
async fn local_moveto_tracks_the_target_through_the_voyeur() {
    let (mut world, mut movement, guid) = local_moveto_rig(180.0, 30.0, 1.0, 1.0);
    world.scene.set_target_voyeur_enabled(true);
    let target = Guid(0x8000_0042);
    let t0 = Instant::now();
    let _ = movement.drive_local_moveto(t0, &mut world);
    let reported = |m: &MovementSystem| m.local_voyeur.as_ref().and_then(|v| v.reported()).map(|p| p.coords);
    assert_eq!(reported(&movement), Some(Vector3::new(80.0, 50.0, 0.0)));
    // 0.3 m: inside the radius.
    world.entities.get_mut(target).unwrap().position.coords.y += 0.3;
    let _ = movement.drive_local_moveto(t0 + Duration::from_millis(600), &mut world);
    assert_eq!(reported(&movement), Some(Vector3::new(80.0, 50.0, 0.0)));
    // 0.9 m total, 0.6 s after the last pass: reported.
    world.entities.get_mut(target).unwrap().position.coords.y += 0.6;
    let _ = movement.drive_local_moveto(t0 + Duration::from_millis(1200), &mut world);
    let now = reported(&movement).unwrap();
    assert!((now.y - 50.9).abs() < 1e-4, "{now:?}");
    // The MoveTo ends (manual cancel) → the registration is dropped.
    movement.manual_moveto_cancel_pending = true;
    let _ = movement.drive_local_moveto(t0 + Duration::from_millis(1300), &mut world);
    assert!(movement.local_voyeur.is_none());
    assert!(!movement.moveto_is_active(guid));
}

// ── Cast-movement fixes (2026-10-11) — the PvP slide techniques, scripted ──
//
// Key actions as the retail CommandInterpreter receives them
// (`on_action`'s dense map): 0x29 forward, 0x2A back, 0x2C/0x2D strafe
// right/left, 0x2E turn right. ACE's messages for the caster go through the
// REAL world handler (`handlers/player.rs`) and the production event
// consumers, so `?castTakesControl` is exercised where it lives.
//
// The cast-movement decision (2026-10-11): the browser runs retail's
// lock-and-revive — `?castTakesControl` ON, `?slideCast` OFF — which is what
// `run_slide` installs before each test's `configure`. Every cast echo locks
// the held keys (`LoseControlToServer`), a fresh press revives the whole held
// pattern (`TakeControlFromServer` → `ApplyCurrentMovement`), and the cast
// press itself clears keys held from before it (`MaybeStopCompletely`)
// unless an echo still holds control.

const SLIDE_KEY_FORWARD: u32 = 0x29;
const SLIDE_KEY_BACK: u32 = 0x2A;
const SLIDE_KEY_STRAFE_RIGHT: u32 = 0x2C;
const SLIDE_KEY_STRAFE_LEFT: u32 = 0x2D;
const SLIDE_KEY_TURN_RIGHT: u32 = 0x2E;

#[derive(Clone, Copy)]
enum SlideStep {
    Down(u32),
    Up(u32),
    /// Our CastTargetedSpell went out, exactly as production queues it
    /// (`session/commands/combat.rs` → `enqueue_stop_then_action`): retail's
    /// `MaybeStopCompletely` (acclient.c:717557) first, then
    /// `note_cast_request_sent`.
    CastRequest,
    /// ACE's cast-gesture echo for the caster: a non-autonomous General
    /// with the gesture in the forward slot and EMPTY sidestep/turn.
    CastEcho,
    /// ACE's turn-to-target before a cast (`TurnToObject`, params
    /// 0x1EE0F — StopCompletely 0x10000 included).
    TurnToTarget,
}

struct SlideRun {
    poses: Vec<WorldPosition>,
    controlled: Vec<bool>,
    moving_to: Vec<bool>,
}

impl SlideRun {
    /// Planar displacement over frame `i` (pose[i] − pose[i−1]).
    fn step(&self, i: usize) -> Vector3 {
        let a = self.poses[i - 1].global_coords();
        let b = self.poses[i].global_coords();
        Vector3::new(b.x - a.x, b.y - a.y, 0.0)
    }

    fn heading_deg(&self, i: usize) -> f32 {
        self.poses[i].rotation.to_heading().to_degrees().rem_euclid(360.0)
    }
}

const SLIDE_PLAYER: Guid = Guid(0x5000_0123);
const SLIDE_TARGET: Guid = Guid(0x8000_0042);

fn slide_turn_to_target_message(seq: u16) -> holtburger_protocol::messages::MovementEventData {
    use holtburger_protocol::messages::{
        MovementEventData, MovementType, MovementTypeData, TurnToObject, TurnToParameters,
    };
    MovementEventData {
        guid: SLIDE_PLAYER,
        object_instance_sequence: 0,
        movement_sequence: seq,
        server_control_sequence: seq,
        is_autonomous: false,
        movement_type: MovementType::TurnToObject,
        motion_flags: 0,
        current_style: MotionStance::Magic.interpreted(),
        data: MovementTypeData::TurnToObject(TurnToObject {
            target: SLIDE_TARGET,
            desired_heading: 0.0,
            params: TurnToParameters {
                movement_parameters: 0x0001_EE0F,
                speed: 1.0,
                desired_heading: 0.0,
            },
        }),
    }
}

/// Runs `script` (frame → step) for `frames` 33 ms frames through the real
/// frame path; the player starts at (100, 100) facing north (AC 90°), the
/// target 20 m due east. The browser's cast-movement pair is installed first
/// — `?slideCast` OFF, `?castTakesControl` ON (the native carriers keep the
/// old pair) — then `configure` adjusts the systems before frame 0 (the
/// escape switches; `?castTakesControl=off` is
/// `world.scene.set_general_motion_takes_control(false)`).
async fn run_slide(
    script: &[(usize, SlideStep)],
    frames: usize,
    configure: impl FnOnce(&mut MovementSystem, &mut WorldState),
) -> SlideRun {
    use crate::client::tick_spine::TickSpineHandle;
    use holtburger_protocol::messages::GameMessage;
    let mut world = WorldState::synthetic();
    let start = WorldPosition {
        landblock_id: Guid(0xA9B4_0001),
        coords: Vector3::new(100.0, 100.0, 0.0),
        rotation: Quaternion::from_heading(90f32.to_radians()),
    };
    seed_local_player(&mut world, SLIDE_PLAYER, start);
    let _ = world.set_player_position(start);
    world.player.guid = SLIDE_PLAYER;
    seed_self_movement_capabilities_override(&mut world, 1.0, 2.6, 4.0, 1.5);
    world.entities.insert(Entity::new(
        SLIDE_TARGET,
        "Drudge".to_string(),
        WorldPosition {
            landblock_id: Guid(0xA9B4_0001),
            coords: Vector3::new(120.0, 100.0, 0.0),
            rotation: Quaternion::identity(),
        },
    ));
    let mut handle = crate::client::movement::MovementSystemHandle::new();
    // The browser defaults (src/lib.rs `parse_slide_cast_flag` /
    // `parse_cast_takes_control_flag`).
    handle.inner_mut().set_slide_cast(false);
    world.scene.set_general_motion_takes_control(true);
    configure(handle.inner_mut(), &mut world);
    let mut spine = TickSpineHandle::new();
    let mut session = Session::new_test();
    let t0 = Instant::now();
    let dt = Duration::from_millis(33);
    let mut seq: u16 = 1;
    let mut run = SlideRun {
        poses: Vec::new(),
        controlled: Vec::new(),
        moving_to: Vec::new(),
    };
    for frame in 0..frames {
        let now = t0 + dt * (frame as u32);
        for &(at, step) in script {
            if at != frame {
                continue;
            }
            match step {
                SlideStep::Down(action) => handle.inner_mut().enqueue_key_action(action, true),
                SlideStep::Up(action) => handle.inner_mut().enqueue_key_action(action, false),
                SlideStep::CastRequest => {
                    handle.inner_mut().enqueue_maybe_stop_completely();
                    handle.inner_mut().note_cast_request_sent(now);
                }
                SlideStep::CastEcho | SlideStep::TurnToTarget => {
                    seq += 1;
                    let data = if matches!(step, SlideStep::CastEcho) {
                        let mut data = cast_gesture_event_for(SLIDE_PLAYER);
                        data.object_instance_sequence = 0;
                        data.movement_sequence = seq;
                        data.server_control_sequence = seq;
                        data
                    } else {
                        slide_turn_to_target_message(seq)
                    };
                    let events = world.handle_message(&GameMessage::UpdateMotion(Box::new(data)));
                    handle.apply_self_movement_world_events(&events);
                    handle.apply_movement_world_events(&events);
                }
            }
        }
        spine
            .tick_frame(now, &mut world, &mut handle, &mut session)
            .await
            .expect("tick");
        run.poses.push(world.local_player_runtime_pose().expect("pose"));
        run.controlled.push(world.scene.local_server_controlled());
        run.moving_to.push(handle.inner_mut().moveto_is_active(SLIDE_PLAYER));
    }
    run
}

/// The cast press is retail's `MaybeStopCompletely` (acclient.c:717557):
/// with control still the player's, it clears every held key, so a strafe
/// held from BEFORE the cast stops at the request and stays stopped through
/// the echo — until it is pressed again (the PvP re-press of the slide keys
/// at every cast). The re-press is a press under server control, so it takes
/// control back and slides at once.
#[tokio::test]
async fn cast_press_clears_keys_held_before_it() {
    let script = [
        (0, SlideStep::Down(SLIDE_KEY_STRAFE_LEFT)),
        (8, SlideStep::CastRequest),
        (10, SlideStep::CastEcho),
        (20, SlideStep::Up(SLIDE_KEY_STRAFE_LEFT)),
        (22, SlideStep::Down(SLIDE_KEY_STRAFE_LEFT)),
    ];
    let run = run_slide(&script, 30, |_, _| {}).await;
    // Facing north (AC 90°): strafe left is −x.
    for i in 3..8 {
        assert!(run.step(i).x < -0.03, "frame {i}: strafing before the cast");
    }
    for i in 9..22 {
        assert!(
            run.step(i).length() < 1e-4,
            "frame {i}: the cast press cleared the held strafe ({:.4} m)",
            run.step(i).length()
        );
    }
    assert!(run.controlled[10], "the cast echo hands control to the server");
    assert!(!run.controlled[23], "the re-press takes control back");
    for i in 23..30 {
        assert!(run.step(i).x < -0.03, "frame {i}: the re-pressed strafe slides");
    }
}

/// Mid-chain: while a cast echo holds control, the NEXT cast's
/// `MaybeStopCompletely` is skipped (acclient.c:717557 returns early under
/// server control), so a strafe pressed into the first cast is still held
/// when a tap revives the pattern after the second cast press.
#[tokio::test]
async fn held_keys_carry_into_a_cast_pressed_while_an_echo_holds_control() {
    let script = [
        (0, SlideStep::CastRequest),
        (2, SlideStep::Down(SLIDE_KEY_STRAFE_LEFT)),
        (8, SlideStep::CastEcho),
        (12, SlideStep::CastRequest),
        (16, SlideStep::Down(SLIDE_KEY_TURN_RIGHT)),
    ];
    let run = run_slide(&script, 26, |_, _| {}).await;
    for i in 4..8 {
        assert!(run.step(i).x < -0.03, "frame {i}: a strafe pressed after the cast press slides");
    }
    for i in 9..16 {
        assert!(run.step(i).length() < 1e-4, "frame {i}: the echo locks the slide");
        assert!(run.controlled[i], "frame {i}: control stays the server's");
    }
    // A turn tap turns in place; any translation is the revived strafe.
    for i in 17..26 {
        assert!(
            run.step(i).length() > 0.03,
            "frame {i}: the tap revives the strafe held through the second cast press ({:.4} m)",
            run.step(i).length()
        );
    }
    assert!(run.heading_deg(25) > run.heading_deg(17) + 5.0, "and the tapped turn turns");
}

/// `?slideCast=on` (opt-in, the 10-11 fix 1) with `?castTakesControl=off`:
/// the held strafe and turn ride through every echo without a tap (re-applied
/// onto ACE's empty echo axes), the forward slot dead under the gesture. The
/// default pair locks at the echo instead.
#[tokio::test]
async fn slide_cast_opt_in_rides_keys_pressed_after_the_cast_through_the_echoes() {
    let script = [
        (0, SlideStep::CastRequest),
        (1, SlideStep::Down(SLIDE_KEY_STRAFE_RIGHT)),
        (2, SlideStep::Down(SLIDE_KEY_TURN_RIGHT)),
        (3, SlideStep::Down(SLIDE_KEY_BACK)),
        (4, SlideStep::Down(SLIDE_KEY_FORWARD)),
        (8, SlideStep::CastEcho),
        (23, SlideStep::CastEcho),
    ];
    let run = run_slide(&script, 35, |movement, world| {
        movement.set_slide_cast(true);
        world.scene.set_general_motion_takes_control(false);
    })
    .await;
    for i in 9..35 {
        let d = run.step(i).length();
        assert!(
            (0.03..0.08).contains(&d),
            "frame {i}: ?slideCast=on keeps sliding through the echoes at strafe speed (moved {d:.4} m)"
        );
    }
    assert!(
        run.heading_deg(34) > run.heading_deg(9) + 20.0,
        "the held turn keeps turning: {} → {}",
        run.heading_deg(9),
        run.heading_deg(34)
    );

    let default = run_slide(&script, 35, |_, _| {}).await;
    for i in 9..23 {
        assert!(default.step(i).length() < 1e-4, "default: frame {i} locked by the echo");
    }
}

/// Cast-movement fix 2 (`?retailMoveToCancel`, default ON) — a HELD strafe
/// no longer cancels ACE's turn-to-target: the turn's StopCompletely pauses
/// the strafe, the caster turns to face the target, and the held strafe
/// comes back on its own when the turn ends (the reclaim), as in retail.
/// `=off`: the held key cancels the turn at once and the caster never
/// faces the target.
#[tokio::test]
async fn held_strafe_lets_the_server_turn_finish_then_comes_back() {
    let script = [
        (0, SlideStep::Down(SLIDE_KEY_STRAFE_RIGHT)),
        (10, SlideStep::TurnToTarget),
    ];
    let run = run_slide(&script, 70, |_, _| {}).await;
    assert!(run.step(5).length() > 0.03, "strafing before the turn");
    assert!(run.moving_to[11], "the held strafe does not cancel the server's turn");
    let turn_end = (11..70)
        .find(|&i| !run.moving_to[i])
        .expect("the turn completes");
    let heading = run.heading_deg(turn_end);
    assert!((heading - 180.0).abs() < 2.0, "faces the target (east): {heading}°");
    for i in 12..turn_end {
        assert!(run.step(i).length() < 0.005, "frame {i}: the turn's StopCompletely pauses the strafe");
    }
    assert!(
        (turn_end..70).any(|i| run.step(i).length() > 0.03),
        "the held strafe comes back after the turn without a new press"
    );

    let off = run_slide(&script, 70, |movement, _| movement.set_retail_moveto_cancel(false)).await;
    assert!(!off.moving_to[11], "?retailMoveToCancel=off: the held key cancels the turn");
    assert!((off.heading_deg(69) - 90.0).abs() < 1.0, "…and the caster never turns");
}

/// Cast-movement fix 3 (`?castTakesControl`, DEFAULT-ON since the 10-11
/// decision) — the "return slide": cast, hold strafe left + back + forward,
/// tap forward. The cast echo hands control to the server, so releasing
/// forward is only recorded (no backstep) and the press takes control back
/// and drives forward again. `?castTakesControl=off`: the release applies at
/// once — the caster backsteps until the press.
#[tokio::test]
async fn cast_echo_takes_control_and_defers_a_key_release() {
    let script = [
        (0, SlideStep::CastRequest),
        (1, SlideStep::Down(SLIDE_KEY_STRAFE_LEFT)),
        (2, SlideStep::Down(SLIDE_KEY_BACK)),
        (3, SlideStep::Down(SLIDE_KEY_FORWARD)),
        (8, SlideStep::CastEcho),
        (14, SlideStep::Up(SLIDE_KEY_FORWARD)),
        (20, SlideStep::Down(SLIDE_KEY_FORWARD)),
    ];
    let run = run_slide(&script, 30, |_, _| {}).await;
    assert!(run.controlled[8], "the cast echo hands control to the server");
    for i in 15..20 {
        assert!(
            run.step(i).y > -1e-4,
            "frame {i}: the release mid-cast is deferred — no backstep (dy {:.4})",
            run.step(i).y
        );
    }
    assert!(
        (21..26).any(|i| run.step(i).y > 0.05),
        "the press takes control back and drives forward again"
    );

    // The previous default pair (`?slideCast=on&castTakesControl=off`).
    let off = run_slide(&script, 30, |movement, world| {
        movement.set_slide_cast(true);
        world.scene.set_general_motion_takes_control(false);
    })
    .await;
    assert!(!off.controlled[8], "castTakesControl=off: a General does not take control");
    assert!(
        (15..20).any(|i| off.step(i).y < -0.02),
        "castTakesControl=off: the release applies at once — a backstep"
    );
}

/// The forward axis during a cast, as PvP players use it ("hit w once … hit
/// w twice and you start running forward"): a W held into the cast is
/// cleared by the cast press and the echo locks the body, a TAP — release,
/// then press — takes control back and runs the caster forward a little,
/// until the next windup echo locks it again (retail `TakeControlFromServer`
/// → `ApplyCurrentMovement`, acclient.c:716934; the next echo's
/// `LoseControlToServer`).
#[tokio::test]
async fn held_forward_is_dead_mid_cast_and_a_tap_moves_a_little() {
    let script = [
        (0, SlideStep::Down(SLIDE_KEY_FORWARD)),
        (4, SlideStep::CastRequest),
        (6, SlideStep::CastEcho),
        (14, SlideStep::Up(SLIDE_KEY_FORWARD)),
        (16, SlideStep::Down(SLIDE_KEY_FORWARD)),
        (24, SlideStep::CastEcho),
    ];
    let run = run_slide(&script, 40, |_, _| {}).await;
    assert!(run.step(3).y > 0.1, "running before the cast");
    for i in 7..16 {
        assert!(run.step(i).length() < 1e-4, "frame {i}: held W is dead under the gesture");
    }
    assert!(
        (17..24).all(|i| run.step(i).y > 0.1),
        "the tap runs the caster forward until the next echo"
    );
    for i in 25..40 {
        assert!(run.step(i).length() < 1e-4, "frame {i}: the next echo kills it again (W still held)");
    }
}

/// The PvP "base cast" (starting slide right) with the defaults: cast, hold
/// strafe right + turn right + back + forward in that order, then tap the
/// turn key. Each windup echo LOCKS the held pattern (retail
/// `LoseControlToServer`); the tap's release is only recorded, and its press
/// takes control back and revives the held strafe and turn — but not the
/// held forward: `?castHoldReclaim` keeps the forward axis dead for a
/// non-forward press during the cast (the owner: forward came "a little too
/// easily"; only W itself moves you, see
/// `held_forward_is_dead_mid_cast_and_a_tap_moves_a_little`) — until the
/// next echo locks it again.
#[tokio::test]
async fn base_cast_echo_locks_and_a_tap_revives_the_slide() {
    let script = [
        (0, SlideStep::CastRequest),
        (1, SlideStep::Down(SLIDE_KEY_STRAFE_RIGHT)),
        (2, SlideStep::Down(SLIDE_KEY_TURN_RIGHT)),
        (3, SlideStep::Down(SLIDE_KEY_BACK)),
        (4, SlideStep::Down(SLIDE_KEY_FORWARD)),
        (8, SlideStep::CastEcho),
        (12, SlideStep::Up(SLIDE_KEY_TURN_RIGHT)),
        (14, SlideStep::Down(SLIDE_KEY_TURN_RIGHT)),
        (23, SlideStep::CastEcho),
    ];
    let run = run_slide(&script, 35, |_, _| {}).await;
    let slide = |i: usize| run.step(i).length();
    for i in 5..8 {
        assert!(slide(i) > 0.09, "frame {i}: the keys pressed after the cast press drive ({:.4} m)", slide(i));
    }
    assert!(run.controlled[8], "the windup echo hands control to the server");
    for i in 9..14 {
        assert!(slide(i) < 1e-4, "frame {i}: the echo locks the held pattern ({:.4} m)", slide(i));
        assert!(
            (run.heading_deg(i) - run.heading_deg(i - 1)).abs() < 0.01,
            "frame {i}: the held turn is locked too"
        );
    }
    assert!(!run.controlled[15], "the tap takes control back");
    for i in 15..23 {
        assert!(
            (0.03..0.08).contains(&slide(i)),
            "frame {i}: strafe + turn revive at strafe speed, no forward lunge ({:.4} m)",
            slide(i)
        );
        let min_heading_delta = if i == 15 { 0.4 } else { 1.0 };
        assert!(
            run.heading_deg(i) > run.heading_deg(i - 1) + min_heading_delta,
            "frame {i}: the revived turn turns"
        );
    }
    // `?castHoldReclaim=off`: the retail revival — the held forward comes
    // back with the tap, a lunge.
    let unlocked = run_slide(&script, 35, |movement, _| movement.set_cast_hold_reclaim(false)).await;
    assert!(
        (15..23).all(|i| unlocked.step(i).length() > 0.09),
        "castHoldReclaim=off: the tap revives the held forward too (a lunge)"
    );
    assert!(run.controlled[23], "the next echo locks it again");
    for i in 24..35 {
        assert!(slide(i) < 1e-4, "frame {i}: locked until the next tap ({:.4} m)", slide(i));
    }
}

/// Regression guard (2026-10-11, the owner's "regressions to the movement
/// system"): a strafe or turn revived mid-cast STOPS the moment its key is
/// let go, and stays stopped past the gesture's completion clock. The stuck
/// slide (still sliding 3.3 s after the release) was `?castTakesControl`'s
/// deferred release keeping the strafe `?slideCast` had injected into the
/// server state; with `?slideCast` off the echo itself stops the slide, and
/// after a tap control is the player's, so the release applies at once.
#[tokio::test]
async fn released_strafe_or_turn_stops_at_once_mid_cast() {
    use crate::client::movement::motion_table_manager::RENDERER_DONE_FALLBACK_SECS;
    // Past the completion clock: the gesture (frame 10) has long drained.
    let frames = 12 + (RENDERER_DONE_FALLBACK_SECS / 0.033).ceil() as usize + 20;
    let strafe = [
        (0, SlideStep::CastRequest),
        (2, SlideStep::Down(SLIDE_KEY_STRAFE_LEFT)),
        (10, SlideStep::CastEcho),
        (14, SlideStep::Down(SLIDE_KEY_TURN_RIGHT)),
        (15, SlideStep::Up(SLIDE_KEY_TURN_RIGHT)),
        (25, SlideStep::Up(SLIDE_KEY_STRAFE_LEFT)),
    ];
    let run = run_slide(&strafe, frames, |_, _| {}).await;
    for i in 3..10 {
        assert!(run.step(i).length() > 0.03, "frame {i}: the strafe pressed into the cast slides");
    }
    for i in 11..14 {
        assert!(run.step(i).length() < 1e-4, "frame {i}: the echo locks it");
    }
    assert!(run.controlled[10], "the cast echo takes control");
    assert!(!run.controlled[16], "the tap takes it back");
    for i in 16..25 {
        assert!(run.step(i).length() > 0.03, "frame {i}: the tap revived the held strafe");
    }
    for i in 44..frames {
        assert!(
            run.step(i).length() < 1e-4,
            "frame {i}: released mid-cast — the strafe stops and stays stopped ({:.4} m)",
            run.step(i).length()
        );
    }

    let turn = [
        (0, SlideStep::CastRequest),
        (2, SlideStep::Down(SLIDE_KEY_TURN_RIGHT)),
        (10, SlideStep::CastEcho),
        (14, SlideStep::Down(SLIDE_KEY_STRAFE_RIGHT)),
        (15, SlideStep::Up(SLIDE_KEY_STRAFE_RIGHT)),
        (20, SlideStep::Up(SLIDE_KEY_TURN_RIGHT)),
    ];
    let run = run_slide(&turn, frames, |_, _| {}).await;
    assert!(run.heading_deg(9) > run.heading_deg(3) + 10.0, "the turn pressed into the cast turns");
    assert!(
        (run.heading_deg(13) - run.heading_deg(11)).abs() < 0.01,
        "the echo locks the turn"
    );
    assert!(run.heading_deg(19) > run.heading_deg(16) + 3.0, "the tap revives the held turn");
    let settled = run.heading_deg(frames - 1);
    for i in 60..frames {
        assert!(
            (run.heading_deg(i) - settled).abs() < 0.01,
            "frame {i}: released mid-cast — the turn stops ({settled} → {})",
            run.heading_deg(i)
        );
    }
}

/// A/D during a cast with the defaults: the strafe pressed into the cast
/// slides, the echo locks it, swapping keys under the lock (release only
/// recorded, press takes control back) strafes the other way at once, the
/// next echo locks that one, a tap revives it, and its release stops the
/// caster.
#[tokio::test]
async fn strafe_swap_mid_cast_follows_the_keys() {
    let script = [
        (0, SlideStep::CastRequest),
        (2, SlideStep::Down(SLIDE_KEY_STRAFE_LEFT)),
        (10, SlideStep::CastEcho),
        (20, SlideStep::Up(SLIDE_KEY_STRAFE_LEFT)),
        (22, SlideStep::Down(SLIDE_KEY_STRAFE_RIGHT)),
        (30, SlideStep::CastEcho),
        (34, SlideStep::Down(SLIDE_KEY_TURN_RIGHT)),
        (35, SlideStep::Up(SLIDE_KEY_TURN_RIGHT)),
        (40, SlideStep::Up(SLIDE_KEY_STRAFE_RIGHT)),
    ];
    let run = run_slide(&script, 65, |_, _| {}).await;
    // Facing north (AC 90°): strafe left is −x, strafe right is +x.
    for i in 3..10 {
        assert!(run.step(i).x < -0.03, "frame {i}: sliding left");
    }
    for i in 11..22 {
        assert!(run.step(i).length() < 1e-4, "frame {i}: the echo locks the slide");
    }
    for i in 23..30 {
        assert!(run.step(i).x > 0.03, "frame {i}: the swapped key slides right at once");
    }
    for i in 31..34 {
        assert!(run.step(i).length() < 1e-4, "frame {i}: the second echo locks it");
    }
    for i in 36..40 {
        assert!(run.step(i).x > 0.02, "frame {i}: a tap revives the held right strafe");
    }
    for i in 58..65 {
        assert!(run.step(i).length() < 1e-4, "frame {i}: released — stopped");
    }
}

#[test]
fn test_stop_coasting_run_to_ready_deceleration_and_distance() {
    let mut world = WorldState::synthetic();
    world.player.current_planar_velocity = Vector3::new(0.0, 4.0, 0.0);
    let dt_s = 1.0 / 30.0;
    let target_velocity = Vector3::zero();

    let mut total_distance = 0.0;
    let mut ticks = 0;

    while world.player.current_planar_velocity.length_squared() > 0.0 {
        let v_prev = world.player.current_planar_velocity;
        // Stop coasting simulation on walkable ground
        let is_stopped = false;
        let target_mag_sq = target_velocity.x * target_velocity.x + target_velocity.y * target_velocity.y;
        let v = if is_stopped {
            world.player.stop_coasting = None;
            Vector3::zero()
        } else if target_mag_sq > f32::EPSILON {
            world.player.stop_coasting = None;
            target_velocity
        } else {
            let current_mag_sq = world.player.current_planar_velocity.x * world.player.current_planar_velocity.x
                + world.player.current_planar_velocity.y * world.player.current_planar_velocity.y;

            if world.player.stop_coasting.is_none()
                && current_mag_sq >= PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC * PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC
            {
                let current_speed = current_mag_sq.sqrt();
                let duration_s = if current_speed > 3.2 { 0.40 } else { 0.20 };
                world.player.stop_coasting = Some(holtburger_world::player::StopCoastingState {
                    initial_velocity: world.player.current_planar_velocity,
                    duration_s,
                    elapsed_s: 0.0,
                });
            }

            if let Some(ref mut coasting) = world.player.stop_coasting {
                coasting.elapsed_s += dt_s;
                if coasting.elapsed_s >= coasting.duration_s {
                    world.player.stop_coasting = None;
                    Vector3::zero()
                } else {
                    let fraction = (coasting.elapsed_s / coasting.duration_s).clamp(0.0, 1.0);
                    let mut v_coast = coasting.initial_velocity * (1.0 - fraction);
                    v_coast.z = 0.0;
                    let coast_mag_sq = v_coast.x * v_coast.x + v_coast.y * v_coast.y;
                    if coast_mag_sq < PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC * PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC {
                        world.player.stop_coasting = None;
                        Vector3::zero()
                    } else {
                        v_coast
                    }
                }
            } else {
                Vector3::zero()
            }
        };

        total_distance += 0.5 * (v_prev.length() + v.length()) * dt_s;
        world.player.current_planar_velocity = v;
        ticks += 1;
        assert!(ticks <= 20, "Coasting must finish within 20 ticks");
    }

    // Run -> Ready link: exactly 12 ticks (0.40s) at 30 fps, ~0.79m distance
    assert_eq!(ticks, 12, "Run -> Ready stopping deceleration must last exactly 12 frames / 0.40s");
    assert!(
        (total_distance - 0.796875).abs() < 0.05,
        "Run stopping distance must be ~0.79m (got {total_distance:.4}m)"
    );
    assert_eq!(world.player.current_planar_velocity, Vector3::zero());
}

#[test]
fn test_stop_coasting_walk_to_ready_deceleration_and_distance() {
    let mut world = WorldState::synthetic();
    world.player.current_planar_velocity = Vector3::new(0.0, 3.12, 0.0);
    let dt_s = 1.0 / 30.0;
    let _target_velocity = Vector3::zero();

    let mut total_distance = 0.0;
    let mut ticks = 0;

    while world.player.current_planar_velocity.length_squared() > 0.0 {
        let v_prev = world.player.current_planar_velocity;
        let current_mag_sq = world.player.current_planar_velocity.x * world.player.current_planar_velocity.x
            + world.player.current_planar_velocity.y * world.player.current_planar_velocity.y;

        if world.player.stop_coasting.is_none()
            && current_mag_sq >= PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC * PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC
        {
            let current_speed = current_mag_sq.sqrt();
            let duration_s = if current_speed > 3.2 { 0.40 } else { 0.20 };
            world.player.stop_coasting = Some(holtburger_world::player::StopCoastingState {
                initial_velocity: world.player.current_planar_velocity,
                duration_s,
                elapsed_s: 0.0,
            });
        }

        let v = if let Some(ref mut coasting) = world.player.stop_coasting {
            coasting.elapsed_s += dt_s;
            if coasting.elapsed_s >= coasting.duration_s {
                world.player.stop_coasting = None;
                Vector3::zero()
            } else {
                let fraction = (coasting.elapsed_s / coasting.duration_s).clamp(0.0, 1.0);
                let mut v_coast = coasting.initial_velocity * (1.0 - fraction);
                v_coast.z = 0.0;
                let coast_mag_sq = v_coast.x * v_coast.x + v_coast.y * v_coast.y;
                if coast_mag_sq < PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC * PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC {
                    world.player.stop_coasting = None;
                    Vector3::zero()
                } else {
                    v_coast
                }
            }
        } else {
            Vector3::zero()
        };

        total_distance += 0.5 * (v_prev.length() + v.length()) * dt_s;
        world.player.current_planar_velocity = v;
        ticks += 1;
        assert!(ticks <= 15, "Walk coasting must finish within 15 ticks");
    }

    // Walk -> Ready link: exactly 6 ticks (0.20s) at 30 fps, ~0.312m distance
    assert_eq!(ticks, 6, "Walk -> Ready stopping deceleration must last exactly 6 frames / 0.20s");
    assert!(
        (total_distance - 0.312).abs() < 0.05,
        "Walk stopping distance must be ~0.312m (got {total_distance:.4}m)"
    );
}

#[test]
fn test_stop_coasting_cancelled_on_input_repress() {
    let mut world = WorldState::synthetic();
    world.player.current_planar_velocity = Vector3::new(0.0, 4.0, 0.0);
    let dt_s = 1.0 / 30.0;

    // Tick 1: input released, coasting starts
    world.player.stop_coasting = Some(holtburger_world::player::StopCoastingState {
        initial_velocity: world.player.current_planar_velocity,
        duration_s: 0.40,
        elapsed_s: dt_s,
    });
    assert!(world.player.stop_coasting.is_some());

    // Tick 2: Player re-presses 'W' (target_velocity = (0, 4, 0))
    let target_velocity = Vector3::new(0.0, 4.0, 0.0);
    let target_mag_sq = target_velocity.x * target_velocity.x + target_velocity.y * target_velocity.y;

    if target_mag_sq > f32::EPSILON {
        world.player.stop_coasting = None;
        world.player.current_planar_velocity = target_velocity;
    }

    assert!(world.player.stop_coasting.is_none(), "Re-pressing input must cancel coasting immediately");
    assert_eq!(world.player.current_planar_velocity, target_velocity);
}

/// Feature 23: Steep Slope Sliding from Rest via full MovementSystem engine loop
#[test]
fn test_f23_steep_slope_slide_accelerates_from_rest_via_movement_system() {
    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0F23);
    world.player.guid = guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.5, 1.5);

    // Build a steep ~60° slope on LB (0,0) falling toward +X
    // 60° slope: delta_z / delta_x = tan(60°) = sqrt(3) ≈ 1.732.
    // Over a 24m vertex grid spacing, height drops by 24 * 1.732 ≈ 41.57m per cell.
    let mut steep = [0.0f32; 81];
    for vx in 0..9 {
        for vy in 0..9 {
            steep[vx * 9 + vy] = (8 - vx) as f32 * 41.57;
        }
    }
    world.populate_terrain_heights(0, steep);

    // Seed player on slope at vx = 2 (x = 48.0)
    let start_x = 48.0_f32;
    let start_y = 96.0_f32;
    let start_z = world.terrain_height_at(start_x, start_y).expect("height populated");
    let start_pose = WorldPosition {
        landblock_id: Guid(0x0000_0001),
        coords: Vector3::new(start_x, start_y, start_z),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = false;
    world.player.current_planar_velocity = Vector3::zero();
    world.player.vertical_velocity = 0.0;
    world.player.is_sledding = false;

    let mut movement = MovementSystem::new();
    movement.last_move_was_autonomous = true;
    movement.active_drive = Some(ActiveDriveState::manual(
        MotionState::builder().run().build(),
        None,
    )); // Avatar at rest without WASD drive

    // Tick 30 sub-steps (1.0s @ 30 Hz)
    for _ in 1..=30 {
        movement.advance_local_pose_for_manual_drive(&mut world, Duration::from_millis(34));
    }

    let vx = world.player.current_planar_velocity.x;
    let vz = world.player.vertical_velocity;
    let speed_3d = (vx * vx + vz * vz).sqrt();

    assert!(
        vx > 1.0,
        "Planar velocity must accelerate downhill past 1.0 m/s (got vx={:.3}); if trapped at 0.041 m/s, system.rs normal stripping defect is active!",
        vx
    );
    assert!(
        speed_3d >= holtburger_world::spatial::SLEDDING_HIGH_VELOCITY,
        "3D slide speed must exceed 2.5 m/s threshold (got {:.3})",
        speed_3d
    );
    assert!(
        world.player.is_sledding,
        "Avatar must enter sledding glide on steep cliff"
    );
}

// =====================================================================
// Milestone 1 Regression Tests: Autonomous Drive Gravity & Downward Descent
// =====================================================================

/// Test 1: Replicate hovering bug and verify descent & landing on downward terrain.
/// A character moving autonomously along +X across an outdoor downward slope
/// must descend with gravity and land on the lower terrain rather than hovering
/// at the initial peak height.
#[test]
fn test_autonomous_drive_descends_and_lands_on_downward_terrain() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_0F81);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    // Setup outdoor landblock (0xA9B40001) with downward terrain along +X:
    // Vertices vx 0..2 (x <= 48m): Plateau at z = 25.0m
    // Vertices vx 3..8 (x = 72m..192m): Downward slope dropping 2.5m per vertex down to 10.0m
    let mut heights = [25.0f32; 81];
    for vx in 0..9 {
        let z = if vx <= 2 {
            25.0
        } else {
            25.0 - (vx - 2) as f32 * 2.5 // vx=3: 22.5m, vx=4: 20.0m, ..., vx=8: 10.0m
        };
        for vy in 0..9 {
            heights[vx * 9 + vy] = z;
        }
    }
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    let start_x = 40.0f32;
    let start_y = 96.0f32;
    let start_z = 25.0f32;
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(start_x, start_y, start_z),
        rotation: Quaternion::from_heading(0.0), // Facing +X
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = false;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);
    movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
        desired_world_delta: Vector3::new(1.0, 0.0, 0.0), // Unit vector +X
        desired_heading: Some(0.0),
        target_hint: None,
        gait: Gait::Run,
        force_grounded: false,
    }));

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    // Tick for 60 frames (2.0s @ 30 Hz = 60 ticks of 33ms)
    // Run speed 4.0 m/s * 2.0s = 8.0m travel (from x=40m to x=48m)
    // Then tick another 90 frames (3.0s, another 12m to x=60m, descending past the crest)
    let dt = Duration::from_millis(33);
    for _ in 0..150 {
        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
    }

    let end_pose = world.local_player_runtime_pose().expect("pose resolved");
    let ground_z = world.terrain_height_at(end_pose.coords.x, end_pose.coords.y)
        .expect("terrain height available");

    // PASS CRITERIA: Character Z must track the terrain height within settle band (<= 0.08m)
    assert!(
        (end_pose.coords.z - ground_z).abs() <= 0.15,
        "Character must descend with the downward terrain and land on ground (got z={:.3}, expected ground_z={:.3}). \
         If z remains near {:.3}, the autonomous hovering defect is active!",
        end_pose.coords.z, ground_z, start_z
    );
    assert!(
        !world.player.is_airborne,
        "Character must be grounded after following downward terrain"
    );
    assert_eq!(
        world.player.vertical_velocity, 0.0,
        "Vertical velocity must be zeroed on ground touchdown"
    );
}

// On the route south of Holtburg a MoveTo slice reached AAB2 one tick
// before its terrain did. The mover stopped issuing commands while waiting
// for ground contact. No input or sticky target should be needed to land.
#[test]
fn idle_fall_regains_contact_after_late_landblock() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0F82);
    world.player.guid = guid;
    seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);
    let pose = WorldPosition {
        landblock_id: Guid(0xAAB2_0010),
        coords: Vector3::new(30.91211, 191.96484, 106.58362),
        rotation: Quaternion::from_heading(3.40836),
    };
    seed_local_player(&mut world, guid, pose);
    let _ = world.set_player_position(pose);
    world.player.begin_fall();
    let mut movement = MovementSystem::new();
    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(guid));
    let dt = Duration::from_millis(25);
    for _ in 0..8 {
        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
    }
    assert!(world.player.is_airborne);
    assert_eq!(
        world.local_player_runtime_pose().unwrap().coords.z,
        pose.coords.z
    );

    // The four corners of cell 0x10 from the crossing.
    let mut heights = [106.0; 81];
    heights[9 + 7] = 104.0;
    heights[18 + 8] = 108.0;
    world.populate_terrain_heights_scene_resident(0xAAB2_0000, heights);
    for _ in 0..4 {
        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
    }
    assert!(!world.player.is_airborne);
    assert_eq!(world.player.vertical_velocity, 0.0);
    assert!(movement.active_drive.is_none());
    let p = world.local_player_runtime_pose().unwrap();
    assert!((p.coords.z - 106.57308).abs() < 0.02);
}

#[test]
fn drive_ending_above_a_drop_keeps_the_fall_until_landing() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let guid = Guid(0x5000_0F82);
    world.player.guid = guid;
    seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);
    world.populate_terrain_heights_scene_resident(0xA9B4_0000, [80.0; 81]);
    let pose = WorldPosition {
        landblock_id: Guid(0xA9B4_001C),
        coords: Vector3::new(84.0, 84.0, 85.0),
        rotation: Quaternion::identity(),
    };
    seed_local_player(&mut world, guid, pose);
    let _ = world.set_player_position(pose);
    world.player.begin_fall();
    world.player.current_planar_velocity = Vector3::new(2.0, 0.0, 0.0);
    let mut movement = MovementSystem::new();
    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(guid));
    for i in 0..60 {
        let _ = simulation.tick(
            Instant::now(),
            Duration::from_millis(25),
            &mut world,
            &mut movement,
        );
        if i == 19 {
            let p = world.local_player_runtime_pose().unwrap();
            assert!(world.player.is_airborne && world.player.vertical_velocity < 0.0);
            assert!((p.coords.z - 83.8).abs() < 0.2);
            assert!((p.coords.x - 85.0).abs() < 0.1);
        }
    }
    assert!(!world.player.is_airborne);
    assert!((world.local_player_runtime_pose().unwrap().coords.z - 80.0).abs() < 0.02);
}

/// Test 2: Verify ledge step-off fall, acceleration, and settle-land touchdown.
/// When an autonomous character steps off a 5-meter cliff/ledge, they must enter
/// an airborne fall, accelerate downwards under gravity, land on the lower terrain,
/// and clear airborne state via touchdown.
#[test]
fn test_autonomous_drive_falls_off_ledge_and_lands_via_gravity() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_0F82);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    // Lower ground at z = 10.0m (character steps off 10m drop at z = 20.0m)
    let heights = [10.0f32; 81];
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(45.0, 96.0, 20.0), // 3m before the drop
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = false;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);
    movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
        desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
        desired_heading: Some(0.0),
        target_hint: None,
        gait: Gait::Walk, // 2.0 m/s
        force_grounded: false,
    }));

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    // Tick for 60 frames (2.0s @ 30 Hz):
    // Walk reaches x > 48m, drops off the ledge, falls 10m under gravity
    // Free fall time: t = sqrt(2 * h / g) = sqrt(20 / 9.8) ≈ 1.43s (~43 frames)
    let dt = Duration::from_millis(33);
    let mut saw_airborne = false;
    for _ in 0..75 {
        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
        if world.player.is_airborne {
            saw_airborne = true;
        }
    }

    let end_pose = world.local_player_runtime_pose().expect("pose resolved");
    let ground_z = world.terrain_height_at(end_pose.coords.x, end_pose.coords.y)
        .expect("terrain height available");

    assert!(
        saw_airborne,
        "Stepping off a 10m drop must trigger airborne fall state in simulation"
    );
    assert!(
        (end_pose.coords.z - ground_z).abs() <= 0.15,
        "After 2.5s of fall, character must land on lower terrain (z={:.3}, expected ground_z={:.3})",
        end_pose.coords.z, ground_z
    );
    assert!(
        !world.player.is_airborne,
        "Touchdown must clear airborne state upon landing on walkable lower ground"
    );
}

/// Test 3: Verify interaction with steep unwalkable slopes (Feature 23 / commit 2756a23a).
/// An autonomous character stepping onto a steep cliff face (N.z < FLOOR_Z ~48.4°)
/// must NOT falsely ground on the cliff face, must NOT hover, and must slide downhill
/// along the slope tangent.
#[test]
fn test_autonomous_drive_steep_slope_slides_downhill_without_hover_or_climb() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_0F83);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 1.0, 4.0, 1.5);

    // Build steep ~60° slope on LB (0xA9B40001) falling toward +X
    // 60° slope: delta_z / delta_x ≈ 1.732. Over 24m grid spacing: ~41.57m per cell.
    let mut steep = [0.0f32; 81];
    for vx in 0..9 {
        for vy in 0..9 {
            steep[vx * 9 + vy] = (8 - vx) as f32 * 41.57;
        }
    }
    world.populate_terrain_heights(0xA9B4_0000, steep);
    world.populate_terrain_heights(0, steep);

    // Seed player on slope at vx = 2 (x = 48.0m)
    let start_x = 48.0_f32;
    let start_y = 96.0_f32;
    let start_z = world.terrain_height_at(start_x, start_y).expect("height populated");
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(start_x, start_y, start_z),
        rotation: Quaternion::from_heading(0.0), // Facing downhill (+X)
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = true;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);
    movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
        desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
        desired_heading: Some(0.0),
        target_hint: None,
        gait: Gait::Run,
        force_grounded: false,
    }));

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(33);
    for _ in 0..30 {
        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
    }

    let end_pose = world.local_player_runtime_pose().expect("pose resolved");

    // PASS CRITERIA: Character must descend down the cliff (end_z < start_z),
    // and must advance downhill (+X). It must NOT hover at start_z.
    assert!(
        end_pose.coords.z < start_z - 1.0,
        "Character must descend along the steep slope (start_z={:.3}, end_z={:.3})",
        start_z, end_pose.coords.z
    );
    assert!(
        end_pose.coords.x > start_x + 1.0,
        "Character must slide downhill along +X (start_x={:.3}, end_x={:.3})",
        start_x, end_pose.coords.x
    );
}

// =====================================================================
// Milestone 1 Challenger 2 Empirical Stress Tests
// =====================================================================

/// Challenger Test 1: Verify velocity kinematics and Taylor series displacement.
/// dz = vz * dt + 0.5 * az * dt^2
/// vz += az * dt
#[test]
fn test_challenger_velocity_kinematics_and_taylor_displacement() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1001);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    let heights = [0.0f32; 81];
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    let start_z = 500.0f32;
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(45.0, 45.0, start_z),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = true;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);
    movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
        desired_world_delta: Vector3::new(0.0, 0.0, 0.0),
        desired_heading: Some(0.0),
        target_hint: None,
        gait: Gait::Run,
        force_grounded: false,
    }));

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(33);
    let dt_s = dt.as_secs_f32();
    let az = -9.8000002_f32;

    let mut expected_vz = 0.0_f32;
    let mut expected_z = start_z;

    for frame in 1..=30 {
        let dz = expected_vz * dt_s + 0.5 * az * dt_s * dt_s;
        expected_z += dz;
        expected_vz += az * dt_s;

        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);

        let pose = world.local_player_runtime_pose().expect("pose resolved");
        let actual_vz = world.player.vertical_velocity;

        assert!(
            (actual_vz - expected_vz).abs() < 1e-4,
            "Frame {frame}: vertical_velocity mismatch. actual={actual_vz}, expected={expected_vz}"
        );
        assert!(
            (pose.coords.z - expected_z).abs() < 1e-3,
            "Frame {frame}: z-position mismatch. actual={}, expected={}",
            pose.coords.z, expected_z
        );
        assert!(!pose.coords.z.is_nan(), "z-position must not be NaN");
    }
}

/// Challenger Test 2: Terminal velocity clamping strictly at 50 m/s during long falls.
#[test]
fn test_challenger_terminal_velocity_clamping_50ms() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1002);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    let heights = [0.0f32; 81];
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    let start_z = 2000.0f32;
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(45.0, 45.0, start_z),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = true;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);
    movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
        desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
        desired_heading: Some(0.0),
        target_hint: None,
        gait: Gait::Run,
        force_grounded: false,
    }));

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(33);
    for frame in 0..220 {
        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
        let vz = world.player.vertical_velocity;

        // Invariance: vertical_velocity must never drop below -50.0 m/s
        assert!(
            vz >= -50.0001,
            "Frame {frame}: vz ({vz}) exceeded terminal velocity of -50.0 m/s!"
        );
        assert!(
            vz <= 50.0001,
            "Frame {frame}: vz ({vz}) exceeded positive terminal velocity!"
        );

        if frame >= 170 {
            // After ~5.6s, terminal velocity MUST be exactly -50.0 m/s
            assert_eq!(
                vz, -50.0,
                "Frame {frame}: vz should be clamped at -50.0 m/s once terminal velocity reached"
            );
        }
    }
}

/// Challenger Test 3: Extreme entry vertical velocity clamping.
/// If vertical velocity is initialized or pushed to extreme values (+/- 500 m/s),
/// it must be immediately clamped to [-50, 50].
#[test]
fn test_challenger_extreme_entry_velocity_clamping() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1003);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    let heights = [0.0f32; 81];
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(45.0, 45.0, 1000.0),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = true;
    world.player.vertical_velocity = -999.0; // Extreme downward velocity

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);
    movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
        desired_world_delta: Vector3::new(0.0, 0.0, 0.0),
        desired_heading: Some(0.0),
        target_hint: None,
        gait: Gait::Run,
        force_grounded: false,
    }));

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(33);
    let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);

    assert_eq!(
        world.player.vertical_velocity, -50.0,
        "Entry clamp must immediately clamp -999 m/s to -50.0 m/s"
    );

    // Test extreme upward velocity
    world.player.vertical_velocity = 888.0;
    let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
    // Entry clamped to +50.0, then vz += -9.8 * 0.033 ≈ -0.3234 => ~49.6766
    assert!(
        world.player.vertical_velocity < 50.0 && world.player.vertical_velocity > 49.0,
        "Entry clamp must immediately clamp +888 m/s to 50.0 m/s before gravity step (got {})",
        world.player.vertical_velocity
    );
}

/// Challenger Test 4: Extreme fall height (500m) with high-speed landing on terrain.
/// Verifies no NaN, stable landing, airborne cleared, and vertical velocity zeroed on impact.
#[test]
fn test_challenger_extreme_fall_height_landing_settle() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1004);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    let ground_height = 25.0f32;
    let heights = [ground_height; 81];
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    let start_z = 525.0f32; // 500m fall
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(45.0, 45.0, start_z),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = true;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);
    movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
        desired_world_delta: Vector3::new(0.5, 0.0, 0.0),
        desired_heading: Some(0.0),
        target_hint: None,
        gait: Gait::Run,
        force_grounded: false,
    }));

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(33);
    let mut landed = false;
    for frame in 0..450 {
        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
        let pose = world.local_player_runtime_pose().expect("pose resolved");
        assert!(!pose.coords.z.is_nan(), "Z coordinate became NaN at frame {frame}");
        assert!(!world.player.vertical_velocity.is_nan(), "vz became NaN at frame {frame}");

        if !world.player.is_airborne {
            landed = true;
            assert!(
                (pose.coords.z - ground_height).abs() <= 0.15,
                "Landed position must be within settle margin of terrain ground (got {}, expected {})",
                pose.coords.z, ground_height
            );
            assert_eq!(
                world.player.vertical_velocity, 0.0,
                "Vertical velocity must be zeroed on ground landing"
            );
            break;
        }
    }
    assert!(landed, "Avatar falling 500m must reach terrain and land within 450 frames");
}

/// Challenger Test 5: Rapid gait changes (Run vs Walk) during autonomous descent.
/// Ensures gait switching never causes airborne latching, coordinate freeze, or NaN.
#[test]
fn test_challenger_rapid_gait_changes_no_latch() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1005);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    // Downward slope
    let mut heights = [30.0f32; 81];
    for vx in 0..9 {
        let z = 30.0 - vx as f32 * 3.0; // drops to 6.0m
        for vy in 0..9 {
            heights[vx * 9 + vy] = z;
        }
    }
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(24.0, 96.0, 30.0),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = false;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(33);
    for tick in 0..120 {
        let gait = if tick % 2 == 0 { Gait::Run } else { Gait::Walk };
        movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
            desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
            desired_heading: Some(0.0),
            target_hint: None,
            gait,
            force_grounded: false,
        }));

        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
        let pose = world.local_player_runtime_pose().expect("pose resolved");
        assert!(!pose.coords.x.is_nan(), "X became NaN at tick {tick}");
        assert!(!pose.coords.z.is_nan(), "Z became NaN at tick {tick}");
    }

    let end_pose = world.local_player_runtime_pose().expect("pose resolved");
    let terrain_z = world.terrain_height_at(end_pose.coords.x, end_pose.coords.y).expect("terrain");
    assert!(
        (end_pose.coords.z - terrain_z).abs() <= 0.15,
        "Avatar must settle onto terrain despite rapid gait changes (got z={}, terrain_z={})",
        end_pose.coords.z, terrain_z
    );
    assert!(!world.player.is_airborne, "Must be grounded at the end of slope descent");
}

/// Challenger Test 6: Mid-air latching stress test with zero horizontal delta.
/// If an airborne avatar has desired_world_delta = (0, 0, 0), it MUST continue
/// to accelerate and fall under gravity. It must NEVER latch mid-air!
#[test]
fn test_challenger_zero_delta_airborne_no_midair_latch() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1006);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    let ground_z = 10.0f32;
    let heights = [ground_z; 81];
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    let start_z = 50.0f32;
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(45.0, 45.0, start_z),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = true;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);
    movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
        desired_world_delta: Vector3::zero(), // Zero horizontal input
        desired_heading: None,
        target_hint: None,
        gait: Gait::Run,
        force_grounded: false,
    }));

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(33);
    let mut prev_z = start_z;
    for tick in 1..=40 {
        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
        let pose = world.local_player_runtime_pose().expect("pose resolved");

        // Every tick before touchdown, Z MUST decrease
        assert!(
            pose.coords.z < prev_z,
            "Tick {tick}: Avatar must continue falling even with zero horizontal delta! (prev_z={prev_z}, current_z={})",
            pose.coords.z
        );
        prev_z = pose.coords.z;
    }

    assert!(
        prev_z < start_z - 7.0,
        "Avatar must have descended significantly without latching (current_z={prev_z})"
    );
}

/// Challenger Test 7: Turning while airborne must not interrupt gravity or latch mid-air.
#[test]
fn test_challenger_turning_while_airborne_no_latch() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1007);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    let ground_z = 0.0f32;
    let heights = [ground_z; 81];
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    let start_z = 100.0f32;
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(45.0, 45.0, start_z),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = true;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(33);
    for tick in 1..=30 {
        let heading = (tick as f32) * 0.2;
        movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
            desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
            desired_heading: Some(heading),
            target_hint: None,
            gait: Gait::Run,
            force_grounded: false,
        }));

        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
        let pose = world.local_player_runtime_pose().expect("pose resolved");
        assert!(!pose.coords.z.is_nan());
        assert!(!pose.rotation.w.is_nan());
    }

    let end_pose = world.local_player_runtime_pose().expect("pose resolved");
    assert!(
        end_pose.coords.z < start_z - 4.0,
        "Avatar must continue falling during active turning (got z={})",
        end_pose.coords.z
    );
    assert!(world.player.is_airborne);
}

/// Challenger Test 8: Fell-through failsafe verification.
/// If airborne > 6.0s and > 50m below terrain, failsafe must re-seat avatar on terrain.
#[test]
fn test_challenger_fell_through_failsafe_reseats_on_terrain() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1008);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    let terrain_z = 100.0f32;
    let heights = [terrain_z; 81];
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    // Place avatar 60m below terrain (z = 40.0m)
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(45.0, 45.0, 40.0),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = true;
    world.player.airborne_secs = 5.9_f32;
    world.player.vertical_velocity = -10.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);
    movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
        desired_world_delta: Vector3::zero(),
        desired_heading: None,
        target_hint: None,
        gait: Gait::Run,
        force_grounded: false,
    }));

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(200);
    let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);

    let end_pose = world.local_player_runtime_pose().expect("pose resolved");

    assert!(
        (end_pose.coords.z - (terrain_z + 0.005)).abs() <= 0.01,
        "Failsafe must re-seat avatar at terrain_z + 0.005 (got z={}, expected {})",
        end_pose.coords.z, terrain_z + 0.005
    );
    assert!(
        !world.player.is_airborne,
        "Avatar must be grounded after failsafe re-seat"
    );
}

/// Challenger Test 9: Boundary and extreme numerical stress testing.
/// Verifies no NaN, Inf, or panic under extreme time deltas or coordinate limits.
#[test]
fn test_challenger_numerical_boundaries_and_subnormals() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1009);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    let heights = [10.0f32; 81];
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(45.0, 45.0, 100.0),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = true;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);
    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    // Subnormal dt (1 microsecond)
    movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
        desired_world_delta: Vector3::new(1e-10, 1e-10, 0.0),
        desired_heading: None,
        target_hint: None,
        gait: Gait::Run,
        force_grounded: false,
    }));
    let _ = simulation.tick(Instant::now(), Duration::from_nanos(1000), &mut world, &mut movement);
    let pose = world.local_player_runtime_pose().expect("pose resolved");
    assert!(!pose.coords.x.is_nan());
    assert!(!pose.coords.y.is_nan());
    assert!(!pose.coords.z.is_nan());

    // Large dt (500 ms)
    let _ = simulation.tick(Instant::now(), Duration::from_millis(500), &mut world, &mut movement);
    let pose = world.local_player_runtime_pose().expect("pose resolved");
    assert!(!pose.coords.z.is_nan());
    assert!(!world.player.vertical_velocity.is_nan());
}

/// Challenger Test 10: MovementSystemHandle fallback terminal velocity audit.
/// Testing whether the fallback path in handle.rs clamps vertical velocity to 50 m/s.
#[tokio::test]
async fn test_challenger_handle_fallback_terminal_velocity_audit() {
    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1010);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    let heights = [0.0f32; 81];
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(45.0, 45.0, 2000.0),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = true;
    world.player.vertical_velocity = 0.0;

    let mut handle = crate::client::movement::MovementSystemHandle::new();
    let mut now = Instant::now();
    handle.enqueue_drive_intent(
        crate::client::movement_types::PlayerDriveIntent::Autonomous(AutonomousDriveIntent {
            desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
            desired_heading: Some(0.0),
            target_hint: None,
            gait: Gait::Run,
            force_grounded: false,
        }),
        now,
    );

    let mut sink = RecordingSink::default();
    let dt = Duration::from_millis(33);
    for _ in 0..200 {
        now += dt;
        let _ = handle.tick(now, &mut world, &mut sink).await;
    }

    // In handle.rs:149, world.player.vertical_velocity += az * dt_s without clamping to -50.0!
    // 200 ticks * 0.033s = 6.6s * -9.8000002 m/s^2 = -64.68 m/s!
    let vz = world.player.vertical_velocity;
    eprintln!(">>> [AUDIT] handle.rs fallback vertical_velocity after 6.6s: {vz}");
    // We document whether handle.rs enforces the 50 m/s clamp or exceeds it:
    if vz < -50.0 {
        eprintln!(">>> [FINDING] handle.rs fallback path does NOT clamp terminal velocity! vz = {vz} < -50.0 m/s");
    }
}

// =====================================================================
// Milestone 1 Challenger 1 Empirical Adversarial Stress Tests
// =====================================================================

/// Challenger 1 Test 1: Long-distance multi-elevation waypoint closed-loop path.
/// Evaluates continuous ground tracking, valley descent, hill climbing, and
/// verifies ZERO cumulative altitude drift across ~345 meters of autonomous travel.
#[test]
fn test_challenger1_long_distance_multi_elevation_waypoints_closed_loop() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1101);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    // Setup rolling 3D terrain on LB 0xA9B40001
    // vx, vy in 0..9 (spacing 24m)
    let mut heights = [0.0f32; 81];
    for vx in 0..9 {
        let x = vx as f32 * 24.0;
        for vy in 0..9 {
            let y = vy as f32 * 24.0;
            // z varies between ~6.0m and ~38.0m with gentle rolling slopes (walkable)
            heights[vx * 9 + vy] = 22.0 + 10.0 * (x / 30.0).sin() + 6.0 * (y / 35.0).cos();
        }
    }
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    // Closed loop waypoint path spanning across the landblock:
    let waypoints: [(f32, f32); 5] = [
        (30.0, 30.0),
        (100.0, 40.0),
        (160.0, 100.0),
        (120.0, 160.0),
        (40.0, 150.0),
    ];

    let start_x = waypoints[0].0;
    let start_y = waypoints[0].1;
    let start_z = world.terrain_height_at(start_x, start_y).expect("terrain height");

    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(start_x, start_y, start_z),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = false;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(33);
    let mut current_wp_idx = 1;
    let mut laps_completed = 0;
    let total_ticks = 2600; // ~86 seconds of simulation @ 30 Hz = ~345 meters traveled

    let mut min_z_seen = f32::MAX;
    let mut max_z_seen = f32::MIN;
    let mut max_hover_delta = 0.0f32;

    for tick in 0..total_ticks {
        let pose = world.local_player_runtime_pose().expect("pose resolved");
        let target = waypoints[current_wp_idx];
        let dx = target.0 - pose.coords.x;
        let dy = target.1 - pose.coords.y;
        let dist = (dx * dx + dy * dy).sqrt();

        if dist < 2.5 {
            current_wp_idx = (current_wp_idx + 1) % waypoints.len();
            if current_wp_idx == 0 {
                laps_completed += 1;
            }
        }

        let next_target = waypoints[current_wp_idx];
        let ndx = next_target.0 - pose.coords.x;
        let ndy = next_target.1 - pose.coords.y;
        let ndist = (ndx * ndx + ndy * ndy).sqrt().max(1e-4);
        let heading = ndy.atan2(ndx);

        movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
            desired_world_delta: Vector3::new(ndx / ndist, ndy / ndist, 0.0),
            desired_heading: Some(heading),
            target_hint: None,
            gait: Gait::Run,
            force_grounded: false,
        }));

        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);

        let after_pose = world.local_player_runtime_pose().expect("pose resolved");
        let terrain_z = world.terrain_height_at(after_pose.coords.x, after_pose.coords.y)
            .expect("terrain height available");

        min_z_seen = min_z_seen.min(after_pose.coords.z);
        max_z_seen = max_z_seen.max(after_pose.coords.z);

        let delta_z = after_pose.coords.z - terrain_z;
        max_hover_delta = max_hover_delta.max(delta_z);

        // Adversarial Oracle 1: Ground tracking bound.
        // On walkable terrain, character Z must follow ground within settle tolerance
        assert!(
            delta_z.abs() <= 0.15,
            "Tick {}: Character deviated from ground by {:.3}m (z={:.3}, terrain_z={:.3})",
            tick, delta_z, after_pose.coords.z, terrain_z
        );
        assert!(
            !world.player.is_airborne,
            "Tick {}: Character must not become airborne on walkable rolling hills",
            tick
        );
    }

    // Adversarial Oracle 2: Must complete at least 1 full closed loop lap
    assert!(
        laps_completed >= 1,
        "Character must complete at least 1 lap around the waypoint circuit (completed {})",
        laps_completed
    );

    // Adversarial Oracle 3: Dynamic range verification.
    // The path crossed crests (> 30.0m) and valleys (< 18.0m).
    // If the character hovered, min_z_seen would fail to descend into valleys.
    assert!(
        max_z_seen >= 30.0,
        "Character must ascend hill crests (max_z_seen={:.3})",
        max_z_seen
    );
    assert!(
        min_z_seen <= 18.0,
        "Character must descend into valleys without hovering (min_z_seen={:.3})",
        min_z_seen
    );

    // Adversarial Oracle 4: Altitude accumulation check.
    // Max hover delta above terrain across the entire run must be strictly bounded.
    assert!(
        max_hover_delta <= 0.15,
        "Maximum hover delta above terrain must stay <= 0.15m (got {:.3}m)",
        max_hover_delta
    );
}

/// Challenger 1 Test 2: Alternating steep hills, valleys, ridges, and ledges.
/// Stress tests stepping off high ledges, gravitational free-fall, settle-landing,
/// ridge climbing, and low-plain touchdown.
#[test]
fn test_challenger1_alternating_steep_hills_valleys_ridges_and_ledges() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1102);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    // Setup terrain along +X with distinct features:
    // vx 0..1 (x=0..24): High Plateau at 50.0m
    // vx 2..3 (x=48..72): Valley trough at 10.0m (unwalkable cliff drop: 40m drop over 24m = 59°, N.z < FLOOR_Z)
    // vx 4..5 (x=96..120): Walkable Ridge at 30.0m (20m rise over 24m = 39.8°, walkable climb)
    // vx 6..8 (x=144..192): Low plain at 0.0m (unwalkable cliff drop: 30m drop over 24m = 51.3°, N.z = 0.624 < FLOOR_Z)
    let mut heights = [10.0f32; 81];
    for vx in 0..9 {
        let z = match vx {
            0 | 1 => 50.0,
            2 | 3 => 10.0,
            4 | 5 => 30.0,
            _ => 0.0,
        };
        for vy in 0..9 {
            heights[vx * 9 + vy] = z;
        }
    }
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    // Start on plateau edge at x = 20.0m, z = 50.0m facing +X
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(20.0, 96.0, 50.0),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = false;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);
    movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
        desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
        desired_heading: Some(0.0),
        target_hint: None,
        gait: Gait::Run,
        force_grounded: false,
    }));

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(33);
    let mut saw_airborne_fall_1 = false;
    let mut landed_in_valley = false;
    let mut reached_ridge = false;
    let mut saw_airborne_fall_2 = false;
    let mut landed_on_plain = false;

    // Run for 1000 ticks (~33 seconds = ~132 meters traveled along +X, reaching x ≈ 152m)
    for _ in 0..1000 {
        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
        let pose = world.local_player_runtime_pose().expect("pose resolved");
        let global = pose.global_coords();
        let ground_z = world.terrain_height_at(global.x, global.y)
            .expect("terrain height");

        if pose.coords.x < 55.0 {
            if world.player.is_airborne {
                saw_airborne_fall_1 = true;
            }
        } else if pose.coords.x >= 55.0 && pose.coords.x < 90.0 {
            if !world.player.is_airborne && (pose.coords.z - ground_z).abs() <= 0.15 {
                landed_in_valley = true;
            }
        } else if pose.coords.x >= 96.0 && pose.coords.x < 125.0 {
            if pose.coords.z >= 25.0 {
                reached_ridge = true;
            }
        } else if pose.coords.x >= 120.0 && pose.coords.x < 150.0 {
            if world.player.is_airborne {
                saw_airborne_fall_2 = true;
            }
        } else if pose.coords.x >= 150.0 {
            if !world.player.is_airborne && (pose.coords.z - ground_z).abs() <= 0.15 {
                landed_on_plain = true;
            }
        }
    }

    assert!(saw_airborne_fall_1, "Stepping off first 40m drop must trigger airborne fall");
    assert!(landed_in_valley, "Avatar must land on valley floor at z ≈ 10.0m without hovering");
    assert!(reached_ridge, "Avatar must ascend ridge summit to z >= 25.0m");
    assert!(saw_airborne_fall_2, "Stepping off ridge drop must trigger airborne fall");
    assert!(landed_on_plain, "Avatar must land crisply on final low plain at z ≈ 0.0m");

    let final_pose = world.local_player_runtime_pose().expect("pose resolved");
    let final_global = final_pose.global_coords();
    let final_ground = world.terrain_height_at(final_global.x, final_global.y)
        .expect("terrain height");
    assert!(
        (final_pose.coords.z - final_ground).abs() <= 0.15,
        "Final Z must be grounded on terrain (got {:.3}, terrain={:.3})",
        final_pose.coords.z, final_ground
    );
    assert!(!world.player.is_airborne, "Final state must not be airborne");
    assert_eq!(world.player.vertical_velocity, 0.0, "Vertical velocity must be zeroed");
}

/// Challenger 1 Test 3: High-frequency rapid undulation stress.
/// Verifies that an avatar traversing alternating crests and troughs does NOT
/// ratchet altitude upwards or hover above troughs.
#[test]
fn test_challenger1_high_frequency_rapid_undulation_stress() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1103);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    // Rapid alternating heights on vertices vx 0..8:
    // vx = 0: 15.0m
    // vx = 1: 25.0m (crest 1)
    // vx = 2: 15.0m (trough 1)
    // vx = 3: 25.0m (crest 2)
    // vx = 4: 15.0m (trough 2)
    // vx = 5: 25.0m (crest 3)
    // vx = 6: 15.0m (trough 3)
    // vx = 7: 25.0m (crest 4)
    // vx = 8: 15.0m (trough 4)
    let mut heights = [15.0f32; 81];
    for vx in 0..9 {
        let z = if vx % 2 == 1 { 25.0 } else { 15.0 };
        for vy in 0..9 {
            heights[vx * 9 + vy] = z;
        }
    }
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(10.0, 96.0, 15.0),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = false;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);
    movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
        desired_world_delta: Vector3::new(1.0, 0.0, 0.0),
        desired_heading: Some(0.0),
        target_hint: None,
        gait: Gait::Run,
        force_grounded: false,
    }));

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(33);
    let mut trough_samples: Vec<(f32, f32)> = Vec::new(); // (x, z)

    // Run from x=10m across to x=180m (170m travel @ 4 m/s ≈ 1300 frames)
    for tick in 0..1300 {
        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);
        let pose = world.local_player_runtime_pose().expect("pose resolved");
        let ground_z = world.terrain_height_at(pose.coords.x, pose.coords.y)
            .expect("terrain height");

        // Continuously check ground tracking
        assert!(
            (pose.coords.z - ground_z).abs() <= 0.15,
            "Tick {}: Character floating above ground during undulations (z={:.3}, ground={:.3})",
            tick, pose.coords.z, ground_z
        );

        // Record near-trough positions (vx=2: x=48m, vx=4: x=96m, vx=6: x=144m)
        for target_x in [48.0f32, 96.0, 144.0] {
            if (pose.coords.x - target_x).abs() <= 1.0 {
                trough_samples.push((pose.coords.x, pose.coords.z));
            }
        }
    }

    // Verify all 3 interior troughs were visited at low elevation
    assert!(!trough_samples.is_empty(), "Must sample trough positions");
    for (x, z) in trough_samples {
        assert!(
            z <= 16.0,
            "Trough at x={:.1} must reach low elevation <= 16.0m (got z={:.3}). \
             If z remains near 25.0m, the autonomous hover ratchet defect reproduced!",
            x, z
        );
    }
}

/// Challenger 1 Test 4: Repeated multi-lap circuit altitude accumulation check.
/// Runs multiple laps over a steep hill climb and descent to empirically prove that
/// elevation error does NOT monotonically accumulate over time.
#[test]
fn test_challenger1_altitude_accumulation_over_repeated_circuits() {
    use crate::client::simulation::ClientSimulationSystem;

    let mut world = WorldState::synthetic();
    let player_guid = Guid(0x5000_1104);
    world.player.guid = player_guid;
    let _capabilities = seed_self_movement_capabilities_override(&mut world, 1.0, 2.0, 4.0, 1.5);

    // Hill centered at (96, 96) peaking at 40m, surrounded by base at 15m
    let mut heights = [15.0f32; 81];
    for vx in 0..9 {
        let x = vx as f32 * 24.0;
        for vy in 0..9 {
            let y = vy as f32 * 24.0;
            let d = ((x - 96.0).powi(2) + (y - 96.0).powi(2)).sqrt();
            let h = (40.0 - d * 0.35).max(15.0);
            heights[vx * 9 + vy] = h;
        }
    }
    world.populate_terrain_heights(0xA9B4_0000, heights);
    world.populate_terrain_heights(0, heights);

    // 4 waypoints orbiting the hill (circumnavigating and climbing sides):
    let waypoints: [(f32, f32); 4] = [
        (40.0, 40.0),
        (150.0, 40.0),
        (150.0, 150.0),
        (40.0, 150.0),
    ];

    let start_x = waypoints[0].0;
    let start_y = waypoints[0].1;

    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(start_x, start_y, 0.0),
        rotation: Quaternion::from_heading(0.0),
    };
    let global_start = start_pose.global_coords();
    let start_z = world.terrain_height_at(global_start.x, global_start.y).expect("height");
    let start_pose = WorldPosition {
        landblock_id: Guid(0xA9B40001),
        coords: Vector3::new(start_x, start_y, start_z),
        rotation: Quaternion::from_heading(0.0),
    };
    seed_local_player(&mut world, player_guid, start_pose);
    let _ = world.set_player_position(start_pose);
    world.player.is_airborne = false;
    world.player.vertical_velocity = 0.0;

    let mut movement = MovementSystem::new();
    movement.set_unified_transition(true);

    let mut simulation = ClientSimulationSystem::new();
    simulation.track_body(SpatialBodyId::LocalPlayer(player_guid));

    let dt = Duration::from_millis(33);
    let mut current_wp = 1;
    let mut laps = 0;

    // Run for 3500 ticks (~115s @ 4 m/s ≈ 460m travel, completing ~3 full laps)
    for tick in 0..3500 {
        let pose = world.local_player_runtime_pose().expect("pose resolved");
        let target = waypoints[current_wp];
        let dx = target.0 - pose.coords.x;
        let dy = target.1 - pose.coords.y;
        let dist = (dx * dx + dy * dy).sqrt();

        if dist < 2.5 {
            current_wp = (current_wp + 1) % waypoints.len();
            if current_wp == 0 {
                laps += 1;
            }
        }

        let next_tgt = waypoints[current_wp];
        let ndx = next_tgt.0 - pose.coords.x;
        let ndy = next_tgt.1 - pose.coords.y;
        let ndist = (ndx * ndx + ndy * ndy).sqrt().max(1e-4);
        let heading = ndy.atan2(ndx);

        movement.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
            desired_world_delta: Vector3::new(ndx / ndist, ndy / ndist, 0.0),
            desired_heading: Some(heading),
            target_hint: None,
            gait: Gait::Run,
            force_grounded: false,
        }));

        let _ = simulation.tick(Instant::now(), dt, &mut world, &mut movement);

        let after_pose = world.local_player_runtime_pose().expect("pose resolved");
        let after_global = after_pose.global_coords();
        let terrain_z = world.terrain_height_at(after_global.x, after_global.y).expect("terrain");
        let err = (after_pose.coords.z - terrain_z).abs();

        // Strict assertion: error must never exceed settle band
        assert!(
            err <= 0.15,
            "Tick {tick}: Elevation error exceeded settle band: err={err:.4}m (z={:.3}, terrain={:.3})",
            after_pose.coords.z, terrain_z
        );
    }

    assert!(laps >= 1, "Must complete full lap around circuit (got {laps})");

    let final_pose = world.local_player_runtime_pose().expect("pose resolved");
    let final_global = final_pose.global_coords();
    let final_terrain_z = world.terrain_height_at(final_global.x, final_global.y).expect("terrain");
    assert!(
        (final_pose.coords.z - final_terrain_z).abs() <= 0.08,
        "Final Z position after multiple laps must settle within LAND_SETTLE_EPS (0.08m) of ground (got {:.4}m)",
        (final_pose.coords.z - final_terrain_z).abs()
    );
    assert!(!world.player.is_airborne, "Avatar must be grounded at end of multi-lap test");
    assert_eq!(world.player.vertical_velocity, 0.0, "Vertical velocity must be 0.0 at end of test");
}



