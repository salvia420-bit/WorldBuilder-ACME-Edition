use super::common::{
    AUTONOMOUS_POSITION_HEARTBEAT_INTERVAL, HUGE_QUANTUM, MAX_QUANTUM, MAX_VELOCITY, MIN_QUANTUM,
    PHYSICS_ENTRY_EPSILON, PLAYER_GROUND_FRICTION_PER_SEC, PLAYER_GROUND_FRICTION_RETAIL,
    PLAYER_LATERAL_ACCELERATION_CAP_M_PER_SEC_SQ, PLAYER_ROTATIONAL_ACCELERATION_RAD_PER_SEC_SQ,
    PLAYER_ROTATIONAL_FRICTION, PLAYER_ROTATIONAL_SNAP_THRESHOLD_RAD_PER_SEC,
    PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC, RETAIL_MAX_QUANTUM, RUN_TURN_FACTOR,
    build_autonomous_position, build_jump, build_motion_state_raw_motion_state,
    build_move_to_state, build_raw_state_raw_motion_state, calc_friction,
    has_autonomous_position_sync_target, local_omega_for_state, local_velocity_for_state,
    normalize_heading, raw_motion_state_with_motion_style, signed_heading_delta,
    step_rotational_velocity,
};
use super::interp_state::{InterpretedForwardCommand, InterpretedState};
use super::jump_charge::{JumpChargeClock, JumpOutcome, JumpRefusal};
use super::motion_interp::{
    MotionInterp, MotionSideEffects, interpreted_velocity_for_state,
    leave_ground_velocity_for_state,
};
use super::motion_table_manager::{MotionTableEvent, MotionTableManager};
use super::move_to::{
    MoveToSteer, MoveToView, USE_MOVETO_DRIVER, WE_ACTION_CANCELLED, WE_I_TELEPORTED,
};
use super::movement_manager::{MovementManager, MovementStruct, USE_UNPACK_MOVEMENT_SEMANTICS};
use super::params::MovementParameters;
use super::stall_recovery::MoveToStallRecovery;
use crate::client::movement_types::{
    AutonomousDriveIntent, ForwardLocomotion, MotionState, MotionStyle, MovementPacketMetadata,
    PlayerDriveIntent, SidestepLocomotion, Turn,
};
use anyhow::Result;
use holtburger_common::sequence::is_newer_u16;
use holtburger_common::{Guid, Quaternion, Vector3};
use holtburger_protocol::messages::game_action::*;
use holtburger_protocol::messages::game_message::RawMotionState;
use holtburger_protocol::messages::movement::{InterpretedMotionCommand, MotionItem};
use holtburger_session::{ActionSink, Session};
use holtburger_world::SolveBodyInput;
use holtburger_world::spatial::{
    InterpStep, LocalDriveControl, LocalDriveGait, LocalStickyStep, PLAYER_CAPSULE_HEIGHT,
    PLAYER_CAPSULE_RADIUS, USE_STICKY_MANAGER,
};
use holtburger_world::{AuthoritativeBodySync, SpatialBodyId, WorldEvent, WorldState};
use holtburger_world::context::WorldContextExt;
use std::collections::HashMap;
use std::time::Duration;
use web_time::Instant;

/// Physics deep-dive 2026-06-01 (gaps 1 + 7) — gate for the
/// clamp-and-subdivide integration loop in
/// [`MovementSystem::advance_local_pose_for_manual_drive`].
///
/// `true` (default): bound the raw per-frame `dt`, drop a
/// `HUGE_QUANTUM`-or-larger hitch, and integrate the frame as a
/// sequence of `<= MAX_QUANTUM` slices with a terminal-velocity clamp
/// and 2nd-order airborne integration — mirroring ACE's
/// `update_object` (`PhysicsObj.cs:4140-4190`).
///
/// `false`: the legacy single-step path that consumes the raw,
/// unbounded `dt` in one symplectic-Euler integration. Retained for
/// A/B comparison; flip to `false` to reproduce the pre-2026-06-01
/// "frame-hitch over-integrates a fall" behaviour.
const USE_QUANTUM_SUBDIVIDED_INTEGRATION: bool = true;

/// Physics deep-dive 2026-06-01 (gap 3) — gate for step-up / step-down
/// in the lateral-clamp + floor-snap path of
/// [`MovementSystem::advance_local_pose_for_manual_drive_slice`].
///
/// `true` (default): when a grounded lateral move is blocked by a
/// riser within
/// [`holtburger_world::spatial::PLAYER_STEP_UP_HEIGHT`], raise the
/// player onto it and let the move continue (curb / stair step); and
/// when the player walks off a drop, follow the surface down for drops
/// within [`holtburger_world::spatial::PLAYER_STEP_DOWN_HEIGHT`] instead
/// of falling at the legacy `LEDGE_FALL_THRESHOLD_M = 0.5` heuristic.
/// Mirrors ACE's `Transition.StepUp`/`StepDown` walkable path
/// (`Transition.cs:746-777,852-870`) capped at
/// `ObjectInfo.StepUpHeight`/`StepDownHeight`. The step-DOWN half runs
/// BOTH outdoors (terrain snap) and indoors (per-poly floor snap, F4-1)
/// — retail `Transition.StepDown` is cell-agnostic.
///
/// `false`: the pre-2026-06-01 behaviour — any riser blocks the move
/// (no step-up at all) and a descent beyond `0.5 m` falls. Retained
/// for A/B comparison.
const USE_STEP_UP_DOWN: bool = true;

/// A7-R1 (2026-06-12, survey A7 §3 row 1) — per-setup step heights.
///
/// `true`: the step-up/step-down caps come from the player's hydrated
/// `Setup.step_up/step_down × Scale.Z` values
/// (`world.player.step_up_height`/`step_down_height`, fallback to the
/// hardcoded constants while unhydrated) — retail
/// `CPartArray::GetStepUpHeight`/`GetStepDownHeight`
/// (`acclient.c:325400-325424`; ACE `PartArray.cs:236-248`, cached per
/// transition at `ObjectInfo.cs:46-47` / `acclient.c:314128-314129`).
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): the hardcoded human-body
/// [`holtburger_world::spatial::PLAYER_STEP_UP_HEIGHT`] (0.6) /
/// [`holtburger_world::spatial::PLAYER_STEP_DOWN_HEIGHT`] (1.5) stay in
/// effect — byte-identical for the player (its Setup `0x02000001`
/// resolves to exactly those values; the flag only matters for scaled /
/// non-human movers once A6 consumes the entity-side fields).
const USE_SETUP_STEP_HEIGHTS: bool = true;

/// physics-collision-2 (2026-10-13) — the local player's transition body
/// from its OWN Setup.
///
/// `true` (default): once the player entity's Setup is resident
/// (`WorldState::setup_mover_body`), [`MovementSystem::transition_profile`]
/// sweeps with that Setup's first two spheres × `obj_scale` and its
/// `step_up`/`step_down` × scale — retail `CPhysicsObj::transition`
/// (acclient.c:320061-320102 `init_sphere(GetNumSphere, GetSphere,
/// m_scale)`) + `OBJECTINFO::init` (:314118-314129), what ACE collides the
/// player with server-side (`PlayerFactory` gives each heritage/sex its own
/// Setup). Setup `0x02000001` (and human female `0x0200004E`, the same
/// bytes) resolves to exactly the hardcoded constants, so human characters
/// are byte-identical; before the Setup is resident the constants stay.
///
/// `false`: every player sweeps as the human Setup `0x02000001`
/// (`ObjectInfo::for_local_player`'s constants). Runtime escape:
/// `?setupPlayerBody=off` ([`MovementSystem::setup_player_body_runtime`]).
const USE_SETUP_PLAYER_BODY: bool = true;

/// A7-R1 — the effective step-up cap for the local player (see
/// [`USE_SETUP_STEP_HEIGHTS`]). Legacy-chain reader: it agrees with
/// [`MovementSystem::transition_profile`]'s const-default body
/// ([`USE_SETUP_PLAYER_BODY`]).
fn player_step_up_height(world: &WorldState) -> f32 {
    if USE_SETUP_STEP_HEIGHTS && let Some(height) = world.player.step_up_height {
        height
    } else if USE_SETUP_PLAYER_BODY
        && let Some(body) = world.setup_mover_body(world.player.guid)
    {
        body.step_up_height
    } else {
        holtburger_world::spatial::PLAYER_STEP_UP_HEIGHT
    }
}

/// A7-R1 — the effective step-down cap for the local player.
fn player_step_down_height(world: &WorldState) -> f32 {
    if USE_SETUP_STEP_HEIGHTS && let Some(height) = world.player.step_down_height {
        height
    } else if USE_SETUP_PLAYER_BODY
        && let Some(body) = world.setup_mover_body(world.player.guid)
    {
        body.step_down_height
    } else {
        holtburger_world::spatial::PLAYER_STEP_DOWN_HEIGHT
    }
}

/// A7-R4 (2026-06-12, unification survey) — the restore → precipice-slide
/// re-attempt that consumes the `backup_pose_for_step_down` the A7-era
/// stub only ever saved/cleared. Retail chain: a grounded step whose
/// step-down probe finds no walkable landing reaches
/// `CTransition::edge_slide` (acclient.c:312685), which restores the
/// saved check position (`restore_check_pos`) and — when the mover still
/// tracks a walkable poly and carries the `EDGE_SLIDE` state bit —
/// calls `SPHEREPATH::precipice_slide` (acclient.c:313980):
/// `CPolygon::find_crossed_edge` on the walkable, orient the lip normal
/// against the motion, `slide_sphere` the move along the lip.
///
/// Ours (single-pass solver, OUTDOOR terrain arm only this pass):
/// - walkable poly = the retail terrain TRIANGLE under the SLICE-ENTRY
///   position ([`WorldState::terrain_cell_triangle_at`]) — the land cell's
///   two-triangle split from `CLandBlockStruct::ConstructPolygons`
///   (acclient.c:354001, split hash @354046), so the DIAGONAL is a
///   crossable edge. Paired with the triangle face normal
///   ([`WorldState::terrain_normal_at`], `triangle_grad_in_cell`), which is
///   the plane the ring lies in: `find_crossed_edge` projects the probe onto
///   the plane through `vertices[0]` using this normal, so ring and normal
///   MUST come from the same triangle. The 24 m cell QUAD this previously
///   used is non-planar on any non-coplanar cell and has no diagonal edge,
///   so it both mis-projected the probe and let a walk-off across the
///   diagonal report "still inside" (no edge stop) until the outer cell
///   boundary — up to 24·√2/2 ≈ 17 m late.
/// - `backup` = the saved post-lateral / pre-descent pose (the retail
///   check position) — its global center is the crossed-edge probe.
/// - the slid move re-probes the SAME step-down decision the original
///   descent used (edge_slide branch (d): `step_down` re-probe then
///   slide, acclient.c:312750-312772); only a walkable `Snap` accepts.
///
/// Returns the accepted landblock-local `(x, y, snap_z)`, or `None` ⇒
/// the caller keeps the existing `begin_fall` path. Gated on the
/// hydrated `PhysicsState::EDGE_SLIDE` bit exactly like retail's
/// `state & 0x200` test (acclient.c:312708).
fn attempt_precipice_slide(
    world: &WorldState,
    backup: &holtburger_common::position::WorldPosition,
    entry_local_xy: (f32, f32),
) -> Option<(f32, f32, f32)> {
    if !world.player.allow_edge_slide {
        return None;
    }
    let global = backup.global_coords();
    // Landblock-local → global XY offset (Z is shared between frames).
    let off_x = global.x - backup.coords.x;
    let off_y = global.y - backup.coords.y;
    let entry_gx = entry_local_xy.0 + off_x;
    let entry_gy = entry_local_xy.1 + off_y;
    // Walkable poly + plane normal under the pre-step (walkable) pose. Both
    // are the SAME retail land-cell triangle (acclient.c:354001) — required by
    // `find_crossed_edge`'s plane projection (acclient.c:360434).
    let tri = world.terrain_cell_triangle_at(entry_gx, entry_gy)?;
    let plane_n = world.terrain_normal_at(entry_gx, entry_gy)?;
    let up = Vector3::new(0.0, 0.0, 1.0);
    let center = Vector3::new(global.x, global.y, global.z);
    let edge_n = holtburger_world::spatial::find_crossed_edge(&tri, plane_n, center, up)?;
    let motion = Vector3::new(
        backup.coords.x - entry_local_xy.0,
        backup.coords.y - entry_local_xy.1,
        0.0,
    );
    let slid = holtburger_world::spatial::precipice_slide_residual(motion, edge_n)?;
    // Restore to the slice-entry XY and take the along-lip component
    // (lateral-only, consistent with the rest of the legacy chain).
    let new_x = entry_local_xy.0 + slid.x;
    let new_y = entry_local_xy.1 + slid.y;
    let new_gx = new_x + off_x;
    let new_gy = new_y + off_y;
    let z2 = world.terrain_height_at(new_gx, new_gy)?;
    let z2 = if USE_WATER_COLLISION {
        // landdefs-terrain-3: retail sinks the resting floor `water_depth`
        // below the plane (`water_floor_offset_at`; `?fallbackWaterRetail`).
        z2 + world.water_floor_offset_at(new_gx, new_gy)
    } else {
        z2
    };
    let outcome = if USE_WALKABLE_STEP_DOWN {
        holtburger_world::spatial::step_down_resolve(
            backup.coords.z,
            z2,
            world.terrain_normal_at(new_gx, new_gy).map(|n| n.z),
            player_step_down_height(world),
            holtburger_world::spatial::FLOOR_Z,
        )
    } else {
        holtburger_world::spatial::step_down_decision(
            backup.coords.z,
            z2,
            player_step_down_height(world),
        )
    };
    match outcome {
        holtburger_world::spatial::StepDownOutcome::Snap(snap_z) => Some((new_x, new_y, snap_z)),
        holtburger_world::spatial::StepDownOutcome::Fall => None,
    }
}

/// A7-R2 (2026-06-12, survey A7 §3 rows 2/3) — walkable step-down.
///
/// `true`: both step-down arms (outdoor terrain + indoor per-poly,
/// F4-1) route through
/// [`holtburger_world::spatial::step_down_resolve`], which adds
/// retail's walkable-landing acceptance — `Transition::StepDown`
/// succeeds only when `contact_plane.N.z >= z_val`
/// (`acclient.c:312664-312669`; ACE `Transition.cs:855-870`) — so a
/// descent onto a steeper-than-[`holtburger_world::spatial::FLOOR_Z`]
/// face FALLS instead of snapping onto it (the downhill complement of
/// F4-2's uphill gate).
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): the shipped height-only
/// [`holtburger_world::spatial::step_down_decision`] — byte-identical.
/// 1070-parked: downhill cliff-face feel check.
const USE_WALKABLE_STEP_DOWN: bool = true;

/// A6/A7-R2 (2026-06-12, W5) — `check_walkable` re-insert probe (survey
/// A7 §3 row 3's other half, deferred at W2 until the A6
/// `transitional_insert` seam existed; S7's `spatial/transition.rs` IS
/// that seam, so this gate lives ONLY inside the unified pipeline and
/// is inert unless [`USE_UNIFIED_TRANSITION`]/`?unifiedTransition=on`
/// routes movement through it).
///
/// `true`: retail `CTransition::step_down`'s acceptance arm
/// (`acclient.c:312662-312673`) — an EDGE_SLIDE mover that did NOT
/// begin the slice on walkable support must show positive walkable
/// evidence at a step-down destination (`CTransition::check_walkable`'s
/// re-insert probe, `acclient.c:312475-312524`;
/// `holtburger_world::spatial::physics::check_walkable` +
/// `check_walkable_probe_depth`) or the snap is refused → fall.
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): the pipeline's step-down acceptance is unchanged
/// — byte-identical. 1070-parked: steep-face descent feel (rides the
/// `?unifiedTransition` eye-test).
const USE_WALKABLE_REINSERT_PROBE: bool = true;

/// A7-R3 (2026-06-12, survey A7 §3 row 8) — landing walkable allowance.
///
/// `true`: airborne touchdown (outdoor terrain snap + indoor per-poly
/// snap-up) tests the landing surface normal against retail's
/// `z_for_landing = 0.0871557`
/// (`holtburger_world::spatial::collision::physics_globals::LANDING_Z`;
/// `acclient.c:40376`, `:312807-312808`, `:312966-312967`) — landing on
/// faces steeper than walkable is ALLOWED (that's the point of the
/// laxer allowance), but near-vertical perching is refused: the player
/// keeps falling, with the slice's lateral displacement slid
/// Stage-1-style along the refused face's tangent
/// (`slide_residual_along_wall_tangent`).
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): touchdown snaps to any surface — byte-identical.
/// 1070-parked: cliff-face jump eye-test.
const USE_LANDING_WALKABLE: bool = true;

/// Slide-latch escape (2026-07-21, live-diagnosed on the stream rig).
///
/// The airborne velocity freeze (the `is_airborne` arm of the velocity
/// smoothing above: `current_planar_velocity` verbatim, no friction, WASD
/// `target_velocity` discarded — trajectory-lock for a ballistic jump arc) is
/// correct *while airborne for a real jump*. But if the mover is left airborne
/// with `vertical_velocity ≈ 0` hovering a few cm ABOVE the terrain plane (a
/// router seam-jump / teleport that flags airborne without a downward vz), the
/// outdoor touchdown gate `pose.coords.z <= terrain_z` never fires — with vz≈0
/// the ballistic z never carries the feet the last cm down INTO the plane — so
/// `is_airborne` latches true forever. The frozen horizontal velocity then
/// produces a constant-speed slide that no amount of WASD can cancel; only a
/// `SetMovementInput(0,0,0)` hard-zero clears it. Confirmed live: ~9 yd/s
/// uncommanded slide, z pinned at -0.9, `cancelPursuit` a no-op, ~9 landblocks
/// off Yaraq before a manual stomp.
///
/// `true` (default): a settling mover (airborne, `vertical_velocity <= 0`)
/// touches down when within [`LAND_SETTLE_EPS`] ABOVE a walkable terrain plane,
/// not only strictly at/below it — snapping z to the plane and clearing
/// `is_airborne` so friction + input resume. A real jump apex sits >>EPS over
/// ground and the ascent is gated out by `vz <= 0`, so a live arc is never
/// short-circuited.
///
/// `false`: byte-identical — touchdown requires `pose.coords.z <= terrain_z`.
const USE_SETTLE_LAND: bool = true;

/// Settle-land tolerance (metres) ABOVE the terrain plane at which an airborne,
/// non-rising mover is grounded (see [`USE_SETTLE_LAND`]). 8 cm: comfortably
/// larger than the frame-to-frame ballistic z step at locomotion speeds, far
/// smaller than any jump-apex clearance. Re-exports the single source of truth in
/// `holtburger_world::spatial` so this (legacy-chain) copy and the reachable
/// `resolve_floor_for_step` gate can never drift.
const LAND_SETTLE_EPS: f32 = holtburger_world::spatial::LAND_SETTLE_EPS;

/// Physics deep-dive 2026-06-01 (gap 3 follow-up) — gate for the
/// edge_slide tangent-slide in the lateral-clamp + step-up path of
/// [`MovementSystem::advance_local_pose_for_manual_drive_slice`].
///
/// `true` (default): when an indoor lateral move is blocked by a wall
/// AND a step-up onto it is REFUSED (the riser is taller than
/// [`holtburger_world::spatial::PLAYER_STEP_UP_HEIGHT`]), don't stop
/// dead against the wall — slide the blocked residual along the wall
/// tangent (`residual - N·(residual·N)`), gated on the player's
/// hydrated `AllowEdgeSlide` flag
/// ([`holtburger_world::PlayerState::allow_edge_slide`]). Mirrors the
/// retail `Stage-1` single-plane case of `Transition.EdgeSlide` →
/// `SpherePath.StepUpSlide` → `Sphere.SlideSphere`
/// (`Physics/{Transition,SpherePath,Sphere}.cs`), whose
/// no-contact-plane branch removes the into-wall component exactly like
/// the wall clamp's own single-iteration slide.
///
/// `false`: the pre-2026-06-01 behaviour — a refused step-up stops the
/// player dead at the clamped delta. Retained for A/B comparison.
///
/// DEFERRED (needs the CTransition multi-substep loop, NOT in this
/// pass): the Stage-2 retail `cliff_slide` cross-product skid
/// (`N_new × N_last`, `Transition.CliffSlide`
/// `Physics/Transition.cs:242-266`), which slides along the SEAM where
/// two non-coplanar walls meet and requires a SECOND
/// `last_known_contact_plane` tracked across substeps — our
/// single-iteration solver maintains only one. The walkable-edge
/// `precipice_slide` + `step_down` re-entry + `save/restore_check_pos`
/// backup-pose machinery are likewise CTransition substep state we do
/// not have. See the TODO at the edge_slide site below.
const USE_EDGE_SLIDE: bool = true;

/// Physics deep-dive 2026-06-02 (precipice_slide re-entry) — gate for the
/// walkable-edge re-entry backup-pose machinery in the floor-Z step-down
/// snap path of [`advance_local_pose_for_manual_drive_slice`]. Mirrors
/// ACE `Transition.EdgeSlide → StepDown → precipice_slide`
/// (`external/ACE/Source/ACE.Server/Physics/Transition.cs:282-319`) and
/// retail `CTransition::save_check_pos` / `restore_check_pos`
/// (`acclient.c:312499-312501`, `312685-312762`).
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): the pre-2026-06-02 behaviour — the step-down
/// decision is applied directly with no backup pose maintained, so the
/// shipped solver is byte-identical. `world.player.backup_pose_for_step_down`
/// is never written or read.
///
/// `true`: the pre-descent pose is saved into
/// `world.player.backup_pose_for_step_down` before the step-down
/// walkability check and cleared once the descent resolves (snap / fall /
/// legacy fallback) — AND (A7-R4, 2026-06-12) the restore →
/// precipice-slide re-attempt CONSUMER is live: when the outdoor
/// step-down probe says `Fall`, [`attempt_precipice_slide`] restores the
/// saved pose, finds the crossed edge of the walkable terrain cell
/// (`CPolygon::find_crossed_edge`, acclient.c:360397, ours
/// [`holtburger_world::spatial::find_crossed_edge`]) and skids the
/// blocked move along the cliff lip
/// ([`holtburger_world::spatial::precipice_slide_residual`],
/// `SPHEREPATH::precipice_slide` acclient.c:313980-314040) — an oblique
/// walk-off rides the edge instead of dropping; a perpendicular walk-off
/// sticks at the lip (the retail behavior). The slide only ACCEPTS when
/// its re-probed landing is a walkable `Snap`; otherwise the legacy
/// `begin_fall` runs unchanged. Outdoor terrain arm only this pass
/// (indoor F4-1 step-down keeps the abrupt fall; the unified
/// `transition.rs` pipeline keeps R4 out-of-scope per its module doc).
/// Pending 1070 eye-test (walk off a cliff lip obliquely), BATCHED.
const USE_PRECIPICE_SLIDE_REENTRY: bool = true;

/// Physics deep-dive 2026-06-01 (cliff_slide Stage-2) — gate for the
/// retail SEAM-skid (`Transition.CliffSlide`,
/// `external/ACE/Source/ACE.Server/Physics/Transition.cs:242-266`,
/// `acclient.c:312005`). SHIPS ON (const below is `true`); with
/// `?cliffSlide=off` the Stage-1 single-plane edge_slide behaviour is
/// bit-for-bit unchanged.
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): a refused step-up that needs to slide always uses
/// the Stage-1 single-plane [`edge_slide_refused_step_up`] tangent slide
/// (`residual - N·(residual·N)`), exactly the pre-2026-06-02 behaviour.
/// `world.player.last_known_wall_normal` is still MAINTAINED (so flipping
/// this on later sees a valid `N_last`) but is never read.
///
/// `true`: when an indoor refused step-up has BOTH a current wall normal
/// `N_new` (this slice's `cell_wall_normal`) and a previously-tracked
/// `N_last` (`world.player.last_known_wall_normal`, carried across slices
/// by the InitLastKnownContactPlane equivalent below), and the current
/// contact plane is a WALL (`N_new.z < FLOOR_Z`), the residual is skidded
/// along the SEAM where the two non-coplanar walls meet via
/// [`holtburger_world::spatial::cliff_slide_residual_along_seam`]
/// (`Cross(N_new, N_last)` → seam → projected residual). If that helper
/// returns `None` (near-parallel planes ⇒ degenerate seam) OR `N_last`
/// is absent (first wall this run), we fall back to the Stage-1
/// single-plane slide. Outdoor exposes no wall normal, so it stays
/// Stage-1-absent (unchanged) regardless of this flag.
///
/// Gated additionally on [`USE_EDGE_SLIDE`] + the hydrated
/// `AllowEdgeSlide` flag (retail reaches `CliffSlide` only through
/// `EdgeSlide`, which requires the `EdgeSlide` ObjectInfo state —
/// `Transition.cs:270`).
const USE_CLIFF_SLIDE: bool = true;

/// Physics deep-dive 2026-06-01 (gap 4) — gate the AutonomousPosition
/// heartbeat on a position change instead of firing unconditionally.
///
/// `true` (default): the 1 s heartbeat (and the arrival sync) only
/// emit a packet when the pose has meaningfully changed since the last
/// one we sent — cell changed, origin/heading moved beyond
/// [`AUTONOMOUS_POSE_EPSILON_M`]/[`AUTONOMOUS_POSE_HEADING_EPSILON_RAD`],
/// or (in-window) the contact plane changed — the contact-BYTE flip only
/// under `?apRetailGate=off`, see [`USE_RETAIL_POSITION_EVENT_GATE`].
/// Mirrors retail
/// `CommandInterpreter::ShouldSendPositionEvent`
/// (`acclient.c:718107-718141`): after the interval elapses it sends on
/// `objcell_id != last || !Frame::is_equal(...)`, and within the
/// interval on a cell or contact-plane change. Stops the heartbeat
/// re-asserting a stale/drifted pose every second.
///
/// `false`: the pre-2026-06-01 behaviour — fire every interval whenever
/// a sync target exists. Retained for A/B comparison.
const USE_AUTONOMOUS_POSITION_CHANGE_GATE: bool = true;

/// Physics deep-dive 2026-06-01 (gap 4) — "meaningfully changed"
/// thresholds for the heartbeat position-change gate. Retail's
/// `Frame::is_equal` (acclient.c:96700) is NOT bit-exact: it compares the
/// origin per component with `AreEqual` (`|Δ| <= 0.0002`) and each
/// quaternion component with `|Δ| < 0.0002`. We keep coarser epsilons
/// because our f32 world-space poses carry ~2-4 mm of integrator round-off
/// (and the per-tick terrain-Z snap), which at retail's 0.2 mm would read as
/// a change and keep the heartbeat alive on a stationary player.
const AUTONOMOUS_POSE_EPSILON_M: f32 = 0.05;
const AUTONOMOUS_POSE_HEADING_EPSILON_RAD: f32 = 0.0035;

/// R1 outbound-1/2/3 (2026-10-08) — the retail AutonomousPosition CADENCE,
/// `CommandInterpreter::SendPositionEvent` / `ShouldSendPositionEvent` /
/// `SendMovementEvent` (acclient.c:718108-718245) and the force-position
/// acknowledgement in `SmartBox::HandleReceivedPosition` (:145125-145249).
///
/// `true` (DEFAULT):
/// 1. **No airborne APs.** Retail builds the pack only `if (transient_state
///    & CONTACT) && (transient_state & ON_WALKABLE)` (:718225-718227); off
///    the ground the call is a no-op that stamps NOTHING, so the first
///    grounded frame sends. Every AP therefore carries `last_contact = 1`.
///    ([`MovementSystem::position_event_ready`] — also quiet while an
///    arrival placement is still pending.)
/// 2. **First grounded frame sends.** The ctor zeroes
///    `last_sent_position.objcell_id` (:717760-717778), so the first
///    eligible `UseTime` differs by cell and sends at once (was: a 1 s
///    settle window first).
/// 3. **MoveToState restarts the window.** `SendMovementEvent` stamps
///    `last_sent_position_time` only (:718190-718191), so for 1 s after any
///    MoveToState the position event stays in its cell/plane-only branch.
/// 4. **Force-position ack.** A newer FORCE_POSITION stamp on our own
///    UpdatePosition blips the player and calls `SendPositionEvent` once
///    (:145244-145248) — one immediate AP at the snapped pose.
/// 5. The in-window branch no longer re-sends on a contact-BYTE flip (that
///    flip only ever meant "just went airborne", which (1) now suppresses);
///    retail's in-window test is a contact-PLANE change, gated separately by
///    [`USE_AP_CONTACT_PLANE_RESEND`].
///
/// Carrier: `?apRetailGate=off`
/// ([`MovementSystem::retail_position_event_gate_runtime`]); `false`
/// restores the pre-2026-10-08 cadence byte-identical.
const USE_RETAIL_POSITION_EVENT_GATE: bool = true;

/// R1 outbound-1 part 2 (2026-10-08) — retail's IN-window re-send trigger:
/// `Plane::operator==(&last_sent_contact_plane, &player->contact_plane) == 0`
/// (acclient.c:718131; `operator==` :717723 is `|ΔN_i| <= 0.0002` and
/// `|Δd| < 0.0002`). Compares the stored `world.player.last_contact_plane`
/// (only written under the retail-ground gate) at each poll against the
/// plane recorded at the last send; both must be known.
///
/// DEFAULT OFF until a stationary multi-tick run and a flat-terrain held-run
/// on real terrain show the per-tick plane is recomputed deterministically
/// (a plane that jitters tick-to-tick would turn this into an AP per tick).
/// Unit-tested through [`MovementSystem::ap_contact_plane_resend_runtime`].
///
/// SLOW-RUN (2026-10-11) — the BROWSER carrier `?apPlaneResend` is DEFAULT ON
/// (`=off` escape); this native const stays off (carrier split, the
/// `USE_SLIDE_CAST` precedent). Every AutonomousPosition comes back from ACE as
/// a self UpdatePosition, and that echo is the only thing that re-arms the
/// local leash (`SmartBox::HandleReceivedPosition` → `ConstrainTo`,
/// acclient.c:145209-145214). Between echoes `ConstraintManager::adjust_offset`
/// (:389478) scales the run once the travel since the last echo passes 10 m
/// outdoors / 5 m indoors (`GetStartConstraintDistance`, :315885). That is the
/// retail "lag slowdown". Without this in-window trigger our echoes come only
/// every second or on a cell change, so a fast runner crosses into that band
/// before every echo, and after every hop or jump (no APs while airborne). A
/// retail client re-sends at each terrain-triangle change. The jitter risk
/// above is bounded by [`AP_PLANE_RESEND_MIN_GAP`].
const USE_AP_CONTACT_PLANE_RESEND: bool = false;

/// SLOW-RUN (2026-10-11) — OURS, not retail: the shortest gap between an
/// AutonomousPosition and an IN-window re-send while [`USE_AP_CONTACT_PLANE_RESEND`]
/// is on. Retail never needed it (its plane is the polygon's own); this bounds a
/// plane that jitters tick-to-tick to 10 APs/s instead of one per frame. A real
/// triangle change is 8-17 m of running apart, so this never delays one.
const AP_PLANE_RESEND_MIN_GAP: Duration = Duration::from_millis(100);

/// SLOW-RUN 2 (2026-10-21) — OURS, not retail: an IN-window AutonomousPosition
/// re-send once the pose is [`AP_TRAVEL_RESEND_M`] from the last AP.
/// [`USE_AP_CONTACT_PLANE_RESEND`]'s triangle trigger fires 8-17 m apart, so at
/// ACE's run-rate cap (Run skill >= 800 → 4.5, i.e. 18 m/s;
/// `MovementSystem.GetRunRate`) the travel since the last echo still passes the
/// 10 m outdoor leash start (`GetStartConstraintDistance`, acclient.c:315885)
/// before most echoes and `ConstraintManager::adjust_offset` (:389478) scales
/// the run — live on the 1070, 109 `cause=leash` slow-run incidents with leash
/// ratios 0.40-0.80, felt as a pulse. Retail runners never reached this speed.
/// Shares the [`AP_PLANE_RESEND_MIN_GAP`] floor (≤ 10 APs/s).
///
/// The BROWSER carrier `?apTravelResend` is DEFAULT ON (`=off` escape); this
/// native const stays off (carrier split, the [`USE_AP_CONTACT_PLANE_RESEND`]
/// precedent).
const USE_AP_TRAVEL_RESEND: bool = false;

/// The travel since the last AP that fires [`USE_AP_TRAVEL_RESEND`]: a quarter
/// of the outdoor leash start (10 m) and half the indoor one (5 m), leaving
/// room for the echo's round trip. 7 APs/s at 18 m/s.
const AP_TRAVEL_RESEND_M: f32 = 2.5;

/// Track B1 — bounded age after which a server-controlled projection
/// (installed by a MoveToObject during a cast) is abandoned if the
/// server never sent a terminating Stop/Invalid. A MoveToObject install
/// carries no timeout of its own and DRIVES the player toward the target
/// every tick, so a dropped terminating packet would otherwise rubber-
/// band / drag the avatar forever. 8 s comfortably outlasts a normal
/// approach-to-cast while still bounding a stuck projection.
const SERVER_PROJECTION_MAX_AGE: Duration = Duration::from_secs(8);

/// F2 (COL-21 structural, 2026-07-27) — the LOCAL player's
/// SERVER-COMMANDED `MoveToObject` / `MoveToPosition` runs on the
/// faithful [`super::move_to::MoveToManager`] driver instead of the
/// approximate [`ServerControlledProjection`] lane.
///
/// Retail has ONE consumer for movement types 6/7 regardless of who
/// asked: `MovementManager::unpack_movement` case 6/7 →
/// `MoveToManager::PerformMovement` → the node pipeline
/// (acclient.c:346133-346145). The local player is not special-cased,
/// and the arrival tail of that pipeline is the sticky handoff —
/// `BeginNextNode` with an empty queue and the `Sticky (0x80)` bit set
/// stashes the target dims, `CleanUp`s and calls
/// `PositionManager::StickTo(top_level_id, radius, height)`
/// (:345553-345566). The projection lane has no node queue, so it
/// reaches neither the turn-then-move ordering (`MoveToObject_Internal`
/// :345859 → `AddTurnToHeadingNode`/`AddMoveToPositionNode`) nor that
/// handoff.
///
/// What this const actually flips is WHICH lane's steering REACHES the
/// body. The wire directive already lands on the driver at HEAD — the
/// `SelfServerControlledMotion` arm of
/// [`Self::apply_movement_world_events`] runs
/// `MovementManager::apply_unpacked_movement`, whose MoveToObject arm
/// calls `MoveToManager::move_to_object` with the full wire params
/// (`USE_UNPACK_MOVEMENT_SEMANTICS`, on) — but
/// [`Self::current_local_drive_control`] returns the PROJECTION arm
/// first, so the driver's per-frame steer was computed and DISCARDED
/// while the projection drove the avatar, and the driver ran its node
/// machine against a pose it did not control. Clearing the projection
/// on this path is what lets the driver's output through; the explicit
/// re-install ([`Self::enqueue_server_controlled_moveto`]) keeps the
/// route self-sufficient if the unpack semantics or (on wasm)
/// `?wireStatePacks=stage1` are off, so flipping this const on can
/// never leave the avatar with no drive at all.
///
/// The driver also retires the [`SERVER_PROJECTION_MAX_AGE`] heuristic
/// on this path — retail's own give-ups take over (`fail_distance`
/// :345689-345692, `CheckProgressMade` :344833, target-gone 0x37
/// :346086).
///
/// REMOTE entities are untouched: they have no `MoveToManager` (the
/// driver is LOCAL-only, [`super::move_to::USE_MOVETO_DRIVER`]) and
/// keep the wire-derived anim hint + server position stream.
///
/// Composition: this const only picks WHICH lane consumes the
/// directive. Steering still requires `USE_MOVETO_DRIVER`; with that
/// const off an install fast-fails 0x36 (the S10 compose rule), so the
/// pair is checked together at the install site and the projection lane
/// takes the directive when either is off. A `MoveToObject` whose
/// target entity is not resolvable also degrades to the projection lane
/// rather than cancelling 0x37 on the next frame — the projection can
/// still drive to the wire `origin`.
///
/// ONE feature, TWO carriers (the [`USE_RETAIL_GROUND`] shape): this
/// const (native default) + the `?serverMoveToDriver=off` URL flag
/// ([`MovementSystem::set_server_moveto_driver`]). Effective predicate:
/// [`MovementSystem::server_moveto_driver_enabled`].
///
/// `true` (DEFAULT): server MoveTo 6/7 for the local player runs the
/// faithful driver (turn node first, `get_command` gait, aux-turn,
/// fail-distance, arrival `StickTo`).
/// `false` / `?serverMoveToDriver=off`: the pre-2026-07-27
/// `ServerControlledProjection` behaviour, byte-identical.
const USE_SERVER_MOVETO_DRIVER: bool = true;

/// F2 follow-on (2026-07-27) — run the LOCAL `StickyManager` step on
/// frames where NO manual drive slice ran.
///
/// Retail's sticky pull is part of the per-object physics pass, not of
/// input handling: `PositionManager::adjust_offset` calls
/// `StickyManager::adjust_offset` on the ONE per-frame offset while
/// `target_id && initialized` (acclient.c:388287-388304 chained at
/// :320029), and `UseTime` runs the 1.0 s timeout regardless of what
/// the player is pressing (:388605-388623). Standing still and swinging
/// is precisely the case the glue exists for.
///
/// Our port had the step wired ONLY inside the manual-drive slice
/// ([`Self::advance_manual_slice_via_transition`], which returns early
/// unless `active_drive` is `Manual`), so an idle player never stepped
/// sticky — including the frame right after a MoveTo arrival, where
/// `finish_pursuit_with_manual_restore` clears `active_drive` to `None`
/// when no manual state is held. The F2 arrival handoff would install a
/// sticky target that then never pulled, and the swing-echo install
/// (`apply_local_sticky_from_invalid`) was inert for a stationary
/// attacker. The step is idempotent per slice — the manual arms keep
/// owning frames they run, this only covers the frames they skip.
///
/// `true` (DEFAULT): sticky steps on drive-less/idle frames too.
/// `false` / `?stickyIdleStep=off`: the pre-2026-07-27 manual-slice-only
/// reach.
const USE_STICKY_IDLE_STEP: bool = true;

/// STICKY-TRANSITION (2026-10-11) — `?stickyIdleTransition`. Owner: "with
/// sticky melee i can get stuck in the air or get sucked into the ground".
///
/// The idle sticky step ([`MovementSystem::step_local_sticky_idle_slice`])
/// moved the pose by the sticky pull and wrote it straight back —
/// `stepped.coords.z = pose.coords.z`, no transition: no terrain following,
/// no step-down, no wall or creature collision, no gravity. A standing
/// attacker glued to a creature that walks downhill was dragged out over
/// empty air at constant height (stuck in the air), one that walks uphill
/// dragged him into the slope (sucked into the ground). It is the common
/// melee case: a server MoveTo arrival clears the drive when no key is held
/// and installs the sticky target, so every swing frame is a drive-less one.
///
/// Retail has no such shortcut. Sticky is one slot of the ONE per-object
/// offset chain: `UpdatePositionInternal` (acclient.c:319989) takes the
/// animation offset, `PositionManager::adjust_offset` lets
/// `StickyManager::adjust_offset` replace its planar half with the pull
/// (z zeroed, :388557; the chain call is :320030), `UpdatePhysicsInternal`
/// then adds the physics velocity and gravity (:320034), and
/// `UpdateObjectInternal` (:322719) validates the result through the
/// transition (:322812) like any other move.
///
/// `true` (DEFAULT): a drive-less slice with a live sticky target runs the
/// same transition pass the manual slice runs
/// ([`MovementSystem::finish_manual_slice_via_transition`] with a zero
/// intent; the composed `?retailLeash` chain applies the pull BEFORE the
/// transition, gravity and landing included). Needs the chain
/// (`SpatialScene::local_retail_leash`, browser default ON); without it the
/// legacy unvalidated step runs. `false` / `?stickyIdleTransition=off`:
/// the pre-2026-10-11 unvalidated step.
const USE_STICKY_IDLE_TRANSITION: bool = true;

/// LANDING-BOUNCE (2026-10-11) — `?landingBounce`. Owner: "when i fall
/// after a jump i should be bouncing a bit".
///
/// Retail lands in two quanta (see `PlayerState::landing_bounce`): the
/// landing quantum's `handle_all_collisions` (acclient.c:321808) reflects
/// the velocity off the contact normal with the body's elasticity,
/// `v -= (1 + e)(v·n)n` (:321872-321886) — the elastic bounce OpenAC ports in
/// `PhysicsObjUpdate.HandleAllCollisions` — and when the bounce's normal part
/// is at least 0.25 m/s the next quantum lifts the body off again
/// (`calc_friction` early-out :316140, `check_contact` :316536,
/// `LeaveGround` :344457). Our landing tail went straight to `land()`, so a
/// hard landing stopped dead. With the player default elasticity 0.05
/// (:40378) the lift-off needs an impact of 5 m/s (a ~1.3 m fall): a full
/// jump lands at 7-10 m/s → a 0.35-0.5 m/s bounce — a standing lander hops
/// ~1 cm for ~0.1 s, a moving one leaves the ground for a quantum (retail's
/// `get_leave_ground_velocity` zeroes the bounce when the motion state has a
/// velocity, :343806) — and the animation replays land → take-off → land
/// (`HitGround` / `LeaveGround`, :344429 / :344457).
///
/// Carrier split (the `USE_SLIDE_CAST` / `?retailLeash` precedent): this
/// native const stays `false`, so the native suite keeps its landing
/// baseline; the browser installs `?landingBounce` (DEFAULT ON, `=off`
/// escape) through [`MovementSystem::set_landing_bounce`].
const USE_LANDING_BOUNCE: bool = false;

/// `calc_friction`'s normal-velocity cutoff (acclient.c:316114 sledding /
/// :316140 walking): a velocity moving away from the contact plane at least
/// this fast is left alone (no projection, no friction) — the smallest
/// bounce that survives into the lift-off quantum.
const LANDING_BOUNCE_LIFTOFF_MIN: f32 = 0.25;

/// `DEFAULT_ELASTICITY` (acclient.c:40378), set by the `CPhysicsObj`
/// constructor (:319546); ACE `PhysicsGlobals.DefaultElasticity`.
const PLAYER_DEFAULT_ELASTICITY: f32 = 0.05;

/// `CPhysicsObj::set_elasticity` ceiling (acclient.c:317061-317083: `< 0` →
/// 0, `> 0.1` → 0.1); ACE `PhysicsGlobals.MaxElasticity`.
const PLAYER_MAX_ELASTICITY: f32 = 0.1;

/// BOUNCE-ALONG-SLOPE (2026-10-11) — `?bounceAlongSlope`. Owner: "when
/// running around outside on somewhat hilly terrain, downhill or maybe if it
/// hits a little bump, the character can kind of go in the air just a little
/// tiny bit … it can happen often".
///
/// The retail-literal lift-off quantum ([`USE_LANDING_BOUNCE`]) relaunches a
/// MOVING lander with `get_leave_ground_velocity` (acclient.c:343806): the
/// motion state's HORIZONTAL velocity, z = the spent jump v_z (0). On a
/// descent that throws the body off the slope like a ski jump (a 15° hill at
/// 12 m/s: 40 frames and 2.2 m of drop clear of the ground), and that flight
/// lands into the slope at `s·sin θ` along its normal — ≥ 5 m/s, another
/// bounce, on any hill steeper than asin(5/s) (24.6° at 12 m/s, 16° at
/// 18 m/s): the runner hops all the way down (`terrain_hop_tests`). The owner
/// asked for the bounce as a jump/fall landing, not as a chain.
///
/// ON (the browser carrier `?bounceAlongSlope`, DEFAULT ON, `=off` escape):
/// - the moving lander's relaunch keeps to the ground it landed on: the state
///   velocity is laid on the landing plane the way `CTransition::adjust_offset`
///   lays a grounded step on it ([`velocity_along_plane`]), plus the bounce's
///   normal speed — a hop of millimetres that comes straight back down;
/// - the landing that ends a bounce lift-off never lifts off again
///   (`PlayerState::bounce_relaunched`): the bounce is spent;
/// - a landing the settle band grounds with no contact plane bounces off the
///   terrain normal under the feet — retail's collision normal there is the
///   terrain plane it touches (`OBJECTINFO::validate_walkable`,
///   acclient.c:314242) — not a level (0,0,1), which overstated a slope
///   landing's impact.
/// A standing lander's hop and every rise are unchanged; a running flat
/// landing keeps its bounce speed (a ~6 mm hop of a few frames instead of one).
/// OFF: the retail-literal horizontal relaunch. Carrier split, like
/// [`USE_LANDING_BOUNCE`]: this native const stays `false` (the native suite
/// keeps the retail-literal baseline); the browser installs it through
/// [`MovementSystem::set_bounce_along_slope`].
const USE_BOUNCE_ALONG_SLOPE: bool = false;

/// BOUNCE-ALONG-SLOPE — lay a velocity on a contact plane the way
/// `CTransition::adjust_offset` lays a grounded step on it
/// (acclient.c:311941-311954): one pressing into the plane is projected onto
/// it, one leaving it is snapped onto it (horizontal kept, z on the plane).
pub(crate) fn velocity_along_plane(v: Vector3, n: Vector3) -> Vector3 {
    let into = v.dot(&n);
    if into <= 0.0 {
        v - n * into
    } else if n.z.abs() > 1e-4 {
        Vector3::new(v.x, v.y, -(n.x * v.x + n.y * v.y) / n.z)
    } else {
        v
    }
}

/// LANDING-BOUNCE — the elasticity a body carries: the wire PhysicsDesc
/// value through retail's `set_elasticity` clamp (acclient.c:317061-317083),
/// else `DEFAULT_ELASTICITY`.
pub(crate) fn retail_elasticity(wire: Option<f64>) -> f32 {
    match wire {
        Some(e) if e.is_finite() => (e as f32).clamp(0.0, PLAYER_MAX_ELASTICITY),
        Some(_) => 0.0,
        None => PLAYER_DEFAULT_ELASTICITY,
    }
}

/// LANDING-BOUNCE — `handle_all_collisions`' elastic response
/// (acclient.c:321872-321886): a velocity INTO the surface (`v·n < 0`) gets
/// `v + n · (−(v·n)(1 + e))`; anything else is untouched.
pub(crate) fn retail_landing_bounce(v: Vector3, n: Vector3, elasticity: f32) -> Vector3 {
    let d = v.dot(&n);
    if d < 0.0 {
        let k = -(d * (elasticity + 1.0));
        v + n * k
    } else {
        v
    }
}

/// LANDING-BOUNCE — the local player's elasticity (its own entity's wire
/// `PropertyFloat::Elasticity`, hydration.rs; ACE sends none for players).
fn local_player_elasticity(world: &WorldState) -> f32 {
    retail_elasticity(world.entities.get(world.player.guid).and_then(|entity| {
        entity
            .properties
            .floats
            .get(&holtburger_common::properties::PropertyFloat::Elasticity)
            .copied()
    }))
}

/// F2 (COL-21) — realized forward speed for a SERVER-commanded MoveTo
/// running on the faithful driver, resolved once at install from the
/// wire envelope.
///
/// Retail chain (the three links F1 already cites on the projection
/// lane): `unpack_movement` case 6 stores the wire `run_rate` into the
/// mover's `my_run_rate` (acclient.c:339571);
/// `CMotionInterp::apply_run_to_command` (:343439) promotes
/// `WalkForward -> RunForward` and scales the interpreted forward speed
/// by `my_run_rate` (:343463-343466) — the WALK arm never reaches that
/// multiply; `MoveToManager::BeginMoveForward` (:345411-345414)
/// installs `params.speed` as the interpreted forward speed, which
/// multiplies BOTH arms.
///
/// The autonomous drive lane's own default
/// (`resolved_manual_run_speed()`) carries the player's PROPERTY run
/// rate and knows nothing about `params.speed`, so without this the
/// driver route would run an ACE melee charge (`speed` 1.5) 1.5x slow
/// and ignore a wire run-rate override — i.e. it would land SLOWER than
/// the F1 projection lane it replaces.
///
/// `None` (the S10 pursuit lane, JS-issued autonomous drives) keeps
/// that lane's landed speed policy untouched.
#[derive(Debug, Clone, Copy, PartialEq)]
struct ServerMoveToDrive {
    /// `RunForward` authored cycle base x the wire `my_run_rate` (m/s)
    /// — the RUN arm's speed before `speed_modifier`.
    run_forward_speed_mps: f32,
    /// `MovementParameters::speed` (:345411) — multiplies both arms.
    speed_modifier: f32,
}

/// Belt-and-braces stale-null-cell watchdog (2026-07-21, live death-respawn
/// paralysis follow-up). `handlers/player.rs`'s `body_cell_null` backstop
/// heals the runtime body the moment the NEXT accepted self `UpdatePosition`
/// arrives, but this tick-level watchdog is the safety net for a session
/// where that follow-up echo is delayed or dropped: the local player's
/// PRE-heal runtime body cell (raw `body.pose.landblock_id`, or the body
/// missing outright — see `reconcile_stale_null_cell`) is allowed to sit at
/// `Guid::NULL` for this long before we force-adopt a healed pose. 3s
/// comfortably outlasts one full accepted-echo round trip (routine self
/// position updates land at ~20 Hz even under backlog) while still
/// resolving well inside a player's patience for "stuck" movement.
const CELL_NULL_STALE_TIMEOUT: Duration = Duration::from_secs(3);

/// Track B1 — landblock-divergence tolerance for abandoning a
/// server-controlled projection. When the player's landblock no longer
/// matches the projection target's landblock the projection can never
/// converge (the per-frame drive only nudges within the target block),
/// so we CLEAR it rather than drive toward a stale cross-block target.
/// The tolerance is one landblock cell in each axis (the projection
/// install seeds the target into the same cell as the request).
const SERVER_PROJECTION_LANDBLOCK_TOLERANCE: u32 = 1;

/// Physics deep-dive 2026-06-01 (Dimension 3, the contested friction
/// *coefficient*) — A/B knob for the grounded ground-friction value.
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): keep the gentler hand-tuned
/// [`holtburger_world::movement_common`-side]
/// [`super::common::PLAYER_GROUND_FRICTION_PER_SEC`] (`0.5`). This is the
/// feel-affecting coefficient the wasm integrator has always used; the
/// accel-cap pipeline was tuned around it.
///
/// `true`: use the retail object-level coefficient
/// [`super::common::PLAYER_GROUND_FRICTION_RETAIL`] (`0.95`, ACE
/// `PhysicsGlobals.DefaultFriction`).
///
/// Default-OFF rationale: the Phase-1 grounding for this deep-dive confirmed
/// (high confidence) that retail's friction *compounds* (it does NOT re-set
/// the decayed velocity to the input target each tick) — but it also found
/// that grounded walking never uses that re-set channel, so it did NOT
/// resolve whether `0.95` is correct for *our* architecture (which smooths a
/// stored velocity toward the target with an accel cap and no explicit
/// `Acceleration*quantum` step). The interaction of `0.95` with that cap at
/// steady state is feel-affecting and needs live eyes on the 1070; flipping
/// it on by default would risk a steady-state speed deficit the grounding
/// could not rule out. So: A/B only, default-OFF, awaiting a live capture.
///
/// Independent of this flag, the contact-plane *projection* + SLEDDING
/// overrides (the geometric fidelity in [`super::common::calc_friction`])
/// are always applied to the grounded friction step — they are a no-op on
/// flat ground and only correct behaviour on slopes, so they carry the
/// low-risk fidelity without touching the contested knob.
const USE_RETAIL_GROUND_FRICTION: bool = true;

/// Physics parity 2026-07-03 (F6) — the pre-parity slide-frame friction:
/// `calc_friction(sledding=true)` on contact-but-NOT-grounded frames
/// (the too-steep-plane slide). Retail applies NO friction there —
/// `calc_friction` is gated on `transient_state & 2` (ON_WALKABLE_TS,
/// acclient.h:3691; acclient.c:316108), which a too-steep contact plane
/// never sets — so a fast cliff slide keeps full gravity acceleration
/// (the SLEDDING 0.2-glide table is only reachable by objects that carry
/// SLEDDING_PS *and* stand on a walkable plane). The retail placement is
/// the grounded-frame residual decay in
/// [`MovementSystem::finish_manual_slice_via_transition`]'s landing tail.
///
/// `false` (DEFAULT): retail behavior — no slide-frame friction.
/// `true`: the documented deviation (a damped "controlled" cliff slide),
/// kept compiled for A/B.
const USE_SLIDE_FRAME_FRICTION: bool = false;

/// Physics parity 2026-07-03 (F1/F2) — the retail `update_object` slice
/// loop (acclient.c:323123-323161; MIN/MAX at :784229/:784235):
///   - entry `dt <= 0.0002` (f32 bits of retail's 0.00019999999):
///     time CONSUMED, nothing integrated;
///   - `dt > 2.0` (HugeQuantum): consumed, nothing integrated;
///   - `dt <= 0.2` (retail MAX_QUANTUM = 1/5): integrated DIRECTLY as ONE
///     quantum — there is NO 1/30 floor on the direct path (`goto
///     LABEL_21`), so a 60 fps client steps physics 16.7 ms EVERY frame;
///   - else: 0.2-sized slices while remaining > 0.2, then the remainder
///     is integrated iff > 1/30 (MIN_QUANTUM) else CARRIED to the next
///     frame (retail advances `update_time` only by the consumed slices).
///
/// `false` (DEFAULT): the shipped ACE-shaped loops stay byte-identical —
/// handle path accumulates-to-1/30 with 0.1 slices ([`quantum_slices`]),
/// spine path passes any remainder > 0.0 (client/simulation.rs). The
/// DECISIONS-A1-O5 ruling (0.1 slices to dodge ACE's documented
/// MoveToManager-turning bug at 0.2) stands until explicitly reopened;
/// flipping this default needs that ruling revisited plus a move_to.rs
/// turn-deadband regression check at 0.2 s slices.
/// `true`: both the handle path
/// ([`MovementSystem::advance_local_pose_for_manual_drive`]) and the
/// spine path take the retail shape above via
/// [`MovementSystem::retail_quantum_schedule`].
const USE_RETAIL_QUANTUM: bool = false;

/// Unified movement pipeline STAGE 1 (2026-06-11) — interpreted-state
/// velocity derivation + retail direct-set grounded velocity model.
/// Design: `apps/holtburger-web/docs/2026-06-11-unified-movement-pipeline/DESIGN.md`
/// (§2 THE VELOCITY CONTRACT, §3 Stage 1). ABSORBS AND RETIRES the
/// 2026-06-09 `USE_DIRECT_GROUND_VELOCITY` (F1-1) gate: its ON path
/// ("direct-set grounded planar velocity to the interpreted-state
/// target") IS this pipeline's grounded behaviour — it must not survive
/// as a second competing speed source.
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): the legacy path, byte-identical pre-stage-1
/// behaviour — `target_velocity` comes from `local_velocity_for_state`
/// (`common.rs:686-734`) and each grounded slice friction-decays the
/// stored planar velocity ([`super::common::PLAYER_GROUND_FRICTION_PER_SEC`]
/// `0.5`) then moves it toward the target clamped to
/// [`super::common::PLAYER_LATERAL_ACCELERATION_CAP_M_PER_SEC_SQ`] (`8.0`)
/// per axis. That interaction has a closed-form steady-state ceiling
/// `v* = 8·q/(1−0.5^q) ≈ 11.7 m/s` (q∈[1/30,0.1]), so any run target above
/// ~11.7 (run_rate > ~2.92, effective Run skill ≳ 460) is UNREACHABLE — the
/// player tops out ~20–35 % below retail's 18 m/s max run, with a 1.5–4 s
/// ice-skating ramp and a ~5 m stop-skid (the F1-1 finding). Kept for A/B.
///
/// `true`: the retail-shaped ONE pipeline — `target_velocity` is derived
/// through the `CMotionInterp` port
/// ([`super::motion_interp::interpreted_velocity_for_state`]):
/// input → `RawMotionState` → `apply_raw_movement` (3× `adjust_motion` +
/// `apply_run_to_command`, `acclient.c:343746-343803`/`:343439-343483`)
/// → `InterpretedMotionState`, ground velocity = base speed (run 4.000
/// from the authored MotionData cycle / walk 3.1199999 from retail's
/// `WalkAnimSpeed` — COL-10) × interpreted speed_mod
/// (already run-rate-multiplied) per `add_motion`
/// (`acclient.c:337431-337474`) + `CSequence::apply_physics`
/// (`acclient.c:339860-339890`); and the grounded planar velocity is set
/// DIRECTLY to that target each slice (retail self-powered locomotion
/// never fights `calc_friction` — `MotionInterp.cs:506-523,678-699`).
/// No accel-cap ramp, no skid; the small-velocity snap still stops
/// instantly on release. Same speed_mod will drive the rig in stage 2 —
/// the anti-ice-skating contract (`acclient.c:337465`). SHIPS ON (const
/// below is `true`); the 1070 gait eye-test (DESIGN.md §3 stage-1 eye-test plan:
/// integrator speed == 4.0×run_rate, raw ACE UpdatePosition deltas
/// agree, zero force-position sequence advances / no snapback); on PASS
/// integrate always-on + mark DONE in url-flags.md per the passed-flag
/// policy.
const USE_INTERPRETED_VELOCITY: bool = true;

/// A4-Q1 (2026-06-11 unification survey) — STAGE 2 completion layer,
/// the retail `MotionTableManager` pending-animation queue
/// ([`super::motion_table_manager`]). Specced ONCE in
/// `docs/2026-06-11-unified-movement-pipeline/DESIGN.md`
/// "STAGE 2 AMENDMENT" (A3-D1 fold).
///
/// `true`: the tick pumps the queue's per-frame completion poll —
/// retail `MotionTableManager::UseTime` tailcalls
/// `CheckForCompletedMotions` (BN pseudo-C
/// `acclient_2013.bndb_pseudo_c.txt:290845-290850`; body
/// `acclient.c:329960`; ACE `MotionTableManager.cs:158-161`), reached
/// per-frame via `CPhysicsObj::update_object_internal` →
/// `CPartArray::HandleMovement` (`acclient.c:322882` →
/// `:325106-325112`).
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): the pump is skipped and — since nothing enqueues
/// until the A3-D2 `PerformMovement`/`motion_done` consumer and the
/// A4-Q2 renderer `AnimationDone` wiring (`?mtQueue=` +
/// `notifyAnimationDone` export) land — the queue is fully inert;
/// current one-shot paths are untouched. Flip plan (DESIGN.md
/// amendment): A3-D2 → A4-Q2 → 1070 eye-test (spam-click truncation,
/// emote-completes-then-gait-resumes), then default-on per the
/// passed-flag policy.
const USE_MOTION_TABLE_QUEUE: bool = true;

/// A3-D3-5 (2026-06-12, unified movement pipeline STAGE 3) —
/// non-charged leave-ground velocity.
///
/// `true`: at a walk-off-ledge airborne transition (`begin_fall`), stamp
/// `current_planar_velocity` from the CLAMPED retail closed form —
/// `CMotionInterp::get_leave_ground_velocity` = `get_state_velocity`
/// (magnitude capped at `run_rate × 4.0`) with the retail fallback to
/// the integrator's velocity when the closed form is ~zero
/// (acclient.c:343806-343843, consumed by `LeaveGround`
/// :344457-344490; ACE `MotionInterp.cs:192`). Fixes survey A3 §3 row 6
/// DIFF-ALGO: the legacy freeze launched the UNCLAMPED diagonal
/// run+strafe composition (~5.7 m/s vs retail's 4.0×rate cap).
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): the legacy trajectory-lock freeze — the planar
/// store is left untouched at launch, byte-identical. Charged-jump
/// departures (interpreted intent via `manual_intent_velocity`, the
/// wasm Jump arm) are unchanged either way (DESIGN.md:487-488).
/// HitGround stays event-less per the recorded decision
/// (DESIGN.md:476-479 — the per-tick re-derive subsumes it).
/// 1070-parked: walk off a ledge at diagonal run+strafe — measured
/// launch speed ≤ run_rate×4.0; jump arcs + arms-up pose UNCHANGED.
const USE_LEAVE_GROUND_VELOCITY: bool = true;

/// A6-T1/T2 (2026-06-12, W3+ spec S7) — the retail transition-pipeline
/// rewrite of the local-player tick spine. ONE feature, TWO carriers:
/// this const (native default) and the `?unifiedTransition=on` URL flag
/// (wasm; parsed in `apps/holtburger-web/src/lib.rs` →
/// `MovementSystemHandle::set_unified_transition` →
/// [`MovementSystem::unified_transition_runtime`]). Effective predicate
/// at every consumption site:
/// [`MovementSystem::unified_transition_enabled`].
///
/// `true` / flag-on: BOTH local-player solver arms route through retail's
/// single pipeline (`CPhysicsObj::transition` →
/// `find_transitional_position`, acclient.c:320061/313171 — ported as
/// [`holtburger_world::spatial::transition`]):
///   - T1: the legacy handle path
///     ([`MovementSystem::advance_local_pose_for_manual_drive_slice`])
///     swaps its single-pass clamp chain for the substep pipeline
///     ([`MovementSystem::advance_manual_slice_via_transition`]).
///   - T2: the canonical tick spine's simulation solve
///     (`client/simulation.rs`) resolves the local player through the
///     SAME pipeline instead of the collision-free
///     `advance_grounded_body_kinematics` arm — killing the W1-created
///     P2b hole where `?unifiedTick=on` manual movement walked through
///     everything, and upgrading the drive arm from buildings-only to
///     the full chain. `?unifiedTick=on&unifiedTransition=on` is the
///     first browser configuration that is simultaneously
///     canonical-spine AND fully-collided.
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): every legacy path is untouched code —
/// byte-identical, rollback is dropping the URL flag.
///
/// Intended behavioral deltas under the flag (why promotion is
/// 1070-eye-test-gated, W6): anti-tunneling substeps, always-available
/// seam skid, per-step cell transit. Needs wasm rebuild; NO manifest
/// bump (no new JS-visible export).
const USE_UNIFIED_TRANSITION: bool = true;

/// Phase 3 B4 (2026-06-28) — route the local player's collision through the
/// decomp-faithful `CTransition` driver (holtburger-dat
/// `transition::driver_validate`, bridged by
/// `holtburger_world::spatial::faithful_bridge`) instead of the existing
/// transition pipeline. ONE feature, TWO carriers: this const (native default)
/// and a runtime carrier ([`MovementSystem::faithful_transition_runtime`], the
/// Phase-B `?faithfulTransition=on` URL flag). Effective predicate:
/// [`MovementSystem::faithful_transition_enabled`].
///
/// `true` (DEFAULT, Phase E 2026-06-28): the dispatcher
/// ([`holtburger_world::spatial::transition::find_transitional_position_dispatch`])
/// routes to the faithful driver — env-cells faithful, in-cell STATICS faithful
/// (Phase C: `SceneObjCell::find_obj_collisions` over `cell_static_physics_bsp`),
/// outdoor via the existing heightfield. Flipped default-on after validation:
/// holtburger-dat `transition::` (252 pass) + the `mod drift` static-stop test,
/// the in-world static-BSP live feed (cells drain real static BSPs), and the
/// in-world A/B (faithful on/off both in-world, grounded, 0 errors). Mirrors the
/// `USE_UNIFIED_TRANSITION = true` convention above. Rollback: revert this const.
///
/// `false` / flag-off: the dispatcher routes to the unchanged existing pipeline
/// (byte-identical). The Phase-B runtime carrier
/// ([`MovementSystem::faithful_transition_runtime`], `?faithfulTransition=on`)
/// remains for forcing the faithful path on when this const is `false`.
const USE_FAITHFUL_TRANSITION: bool = true;

/// Phase 3 Phase D (2026-06-28) — extend the faithful `CTransition` driver to
/// OUTDOOR terrain (land-cell triangle polygons + buildings/statics + entities)
/// instead of delegating outdoor poses to the approximate heightfield pipeline.
/// Read ONLY when the faithful path is already active
/// ([`MovementSystem::faithful_transition_enabled`]); it gates the OUTDOOR
/// branch INSIDE
/// [`holtburger_world::spatial::faithful_bridge::faithful_find_transitional_position`]
/// (WS3/WS4) — the indoor env-cell path is unaffected.
///
/// ONE feature, TWO carriers (mirrors [`USE_FAITHFUL_TRANSITION`]): this const
/// (native default) + a runtime carrier
/// ([`MovementSystem::faithful_outdoor_runtime`], the `?faithfulOutdoor=off` URL
/// flag). Effective predicate: [`MovementSystem::faithful_outdoor_enabled`],
/// threaded as the `faithful_outdoor` dispatch arg (WS4).
///
/// `true` (DEFAULT, Phase D): an outdoor pose floods the sphere-radius land-cell
/// ring (`add_all_outside_cells_sphere`) and collides against each cell's 2
/// terrain triangles → buildings/statics BSP → entities, mirroring decomp
/// `CLandCell::find_collisions` (acclient.c:354887).
///
/// `false` / `?faithfulOutdoor=off`: outdoor poses delegate to the existing
/// heightfield pipeline (the Phase A/B/C behavior), byte-identical. The escape
/// for the Phase D A/B rollback.
const USE_FAITHFUL_OUTDOOR: bool = true;

/// MoveTo refactor phase D (2026-10-10) — the LOCAL player's MoveTo moves
/// the body by its own motion. Retail's MoveToManager only `_DoMotion`s
/// (acclient.c:344753): the RunForward / WalkForward / WalkBackwards node
/// and the 20° aux turns land on the player's interp, and the body travels
/// by that motion — along its facing, at the table speed × `params.speed` ×
/// run rate (`apply_run_to_command`, :343439). ON: the local MoveTo's body
/// drive is the registry interp's interpreted state through
/// `MotionInterp::ground_velocity` (the manual lane's own speed source)
/// plus its turn axis ([`MovementSystem::local_moveto_motion_control`]); the
/// wire sends and the rig hints still ride the steer's autonomous intent,
/// unchanged. Fixes investigation D-1 (an ACE charge's `speed 1.5` and the
/// envelope run rate were dropped on the web) and D-3 (the walk followed
/// the direct bearing, not the facing). `false` / `?localMoveToMotion=off`:
/// the steer's unit bearing × the gait speed, as before.
const USE_LOCAL_MOVETO_MOTION: bool = true;

/// Cast-movement fix 2 (2026-10-11) — only a FRESH input edge cancels the
/// local player's server MoveTo/TurnTo, as in retail: raw input cancels a
/// MoveTo through the `CancelMoveTo` bit of the `DoMotion` a key PRESS issues
/// (`CMotionInterp::DoMotion` acclient.c:344600, `SBYTE1(bitfield) < 0`), and
/// a press while the server holds control runs `TakeControlFromServer` →
/// `StopCompletely` (:716934). A key that is merely HELD issues nothing, so
/// ACE's turn-to-target before a cast (`TurnToObject` with StopCompletely,
/// :345242) pauses a held strafe, turns the caster, and the held keys come
/// back when the turn ends (the `UseTime` reclaim, :717595). ON: the M4.5
/// "held non-idle manual drive wins" arm is dropped; the fresh-edge cancel
/// stays. `false` / `?retailMoveToCancel=off`: a held key cancels at once
/// (the pre-2026-10-11 M4.5 shape — the caster never turned to the target).
const USE_RETAIL_MOVETO_CANCEL: bool = true;

/// Phase 3 Phase E1 / WS-D (2026-06-29) — faithful walkable STEP-UP / slope &
/// ledge climbing. When on, a grounded CONTACT mover that walks into a walkable
/// up-slope / ramp / stair / ledge CLIMBS it (the decomp `CSphere::step_sphere_up`
/// → `CTransition::step_up` path, gated by `step_up_height < radsum + EPSILON −
/// disp.z`) instead of stopping at the base. Read ONLY when the faithful path is
/// already active ([`MovementSystem::faithful_transition_enabled`]); the climb
/// only exists inside the faithful `CTransition` driver. The WS-B (indoor BSP)
/// and WS-C (outdoor terrain) climb seams read it via the
/// `CTransition::faithful_stepup` carrier threaded through the dispatch.
///
/// ONE feature, TWO carriers (mirrors [`USE_FAITHFUL_OUTDOOR`]): this const
/// (native default) + a runtime carrier
/// ([`MovementSystem::faithful_stepup_runtime`], the `?stepUp=off` URL flag).
/// Effective predicate: [`MovementSystem::faithful_stepup_enabled`], threaded as
/// the `faithful_stepup` dispatch arg.
///
/// `true` (DEFAULT, Phase E1): climb walkable up-slopes/ledges.
///
/// `false` / `?stepUp=off`: the pre-E1 behavior — a grounded mover stops at the
/// base of a walkable up-slope (the climb-on vs stop-at-base A/B rollback).
const USE_FAITHFUL_STEPUP: bool = true;

/// FU-3 (2026-07-20) — dynamic-object (entity) collision arm for the LIVE
/// faithful `CTransition` driver. The faithful branch of
/// [`holtburger_world::spatial::transition::find_transitional_position_dispatch`]
/// collides ONLY the cell env-BSP + baked cell statics; dynamic entities
/// (doors, monsters, players) NEVER block the local player there — a parity
/// gap versus retail, where `CObjCell::find_obj_collisions` sweeps resident
/// dynamic objects too. When on, the live faithful slice
/// ([`Self::finish_manual_slice_via_transition`]) clamps the REALIZED lateral
/// residual against collidable entity cylinders
/// ([`holtburger_world::spatial::clamp_delta_against_entities`]) AFTER the
/// dispatch resolves terrain/env/static geometry + grounding.
///
/// Ethereal exemption is free: the gather honors
/// [`holtburger_world::entity::Entity::is_collidable`] (false for
/// `ETHEREAL | IGNORE_COLLISIONS`, retail acclient.c ~316196-316299), so an
/// OPEN (ethereal) door is exempt and a CLOSED (collidable) door blocks. The
/// `IGNORE_CREATURES` object-state gate is honored too (mirrors
/// `GeometryCaches::gather`).
///
/// ONE feature, TWO carriers (mirrors [`USE_UNIFIED_TRANSITION`]): this const
/// (native default) + a runtime carrier
/// ([`MovementSystem::faithful_entity_collision_runtime`]). Effective
/// predicate: [`MovementSystem::faithful_entity_collision_enabled`]. The clamp
/// is read ONLY when [`Self::faithful_transition_enabled`] is also on (it fills
/// the faithful driver's gap; the non-faithful pipeline already clamps entities
/// per-step inside `insert_check_offset`).
///
/// `false` (DEFAULT): the live faithful path is unchanged — entities do not
/// block (the pinned parity gap). `true`: entities block laterally.
///
/// The clamp touches the XY residual ONLY: the vertical grounding /
/// contact-plane / `frames_stationary_fall` state derived from the transition
/// `outcome` is left untouched, so a blocked entity cannot corrupt grounding.
const USE_FAITHFUL_ENTITY_COLLISION: bool = false;

/// (2026-06-30) — extend the faithful driver's persistent `ON_WALKABLE`
/// grounded-latch to OUTDOOR poses standing on a resident static/building
/// surface (e.g. a building ROOF), so jumping onto a roof STAYS instead of
/// sliding off + reverting to the jump origin. The roof is collided by the same
/// static-BSP narrow-phase as indoor floors (building physics BSP staged into
/// `cell_static_physics_bsp` by the 0x01/0x02 building-BSP bake), but the
/// pre-existing `ON_WALKABLE` entry stamp fired `is_indoors()`-only
/// (`faithful_bridge.rs`), so an outdoor roof was collided as a wall yet never
/// grounded. ONE feature, TWO carriers (mirrors [`USE_FAITHFUL_STEPUP`]): this
/// const (native default) + the `?roofGrounding=off` URL flag
/// ([`MovementSystem::outdoor_static_grounding_runtime`]). Effective predicate:
/// [`MovementSystem::outdoor_static_grounding_enabled`], baked into
/// `TransitionGates::outdoor_static_grounding`. The read site additionally gates
/// on a resident static BSP in the begin cell so the pure-terrain heightfield
/// cliff-stop is unaffected.
///
/// `true` (DEFAULT): outdoor static/building roofs are walkable + grounded.
/// `false` / `?roofGrounding=off`: the pre-2026-06-30 indoor-only latch.
const USE_OUTDOOR_STATIC_GROUNDING: bool = true;

/// (2026-07-02) — retail outdoor GROUND MOVEMENT in the faithful driver:
/// enables OBJECTINFO `step_down` (retail `OBJECTINFO::init`,
/// acclient.c:314131 — always true for a non-missile mover), stamps the
/// persistent CONTACT|ON_WALKABLE grounded latch for OUTDOOR terrain
/// (retail `get_object_info`, acclient.c:319074-319099), and seeds/carries
/// the mover's stored contact plane across slices (`init_contact_plane` /
/// `init_last_known_contact_plane`, acclient.c:315599/315612 →
/// `world.player.last_contact_plane`). Together these arm the already-
/// ported retail chain the live path never reached: the step-down snap
/// (feet planted downhill, acclient.c:312961-313009 + walk_interp bound
/// :314259-314280), the FLOOR_Z slope refusal (steep contact → `step_down`
/// rejects at `N.z < 0.664`, :312666), `edge_slide` → `cliff_slide`
/// (slide down/along a too-steep face, :312685-312791) and the lip
/// block/slide (Collided step re-pinned via last-known plane,
/// `validate_transition` branch A). Jump keeps its retail bypass: an
/// airborne entry stamps NEITHER bit, so edge protection does not apply
/// mid-air (retail `CMotionInterp::jump` → `set_on_walkable(0)`,
/// acclient.c:344247).
///
/// ONE feature, TWO carriers (mirrors [`USE_OUTDOOR_STATIC_GROUNDING`]):
/// this const (native default) + the `?retailGround=off` URL flag
/// ([`MovementSystem::retail_ground_runtime`]). Effective predicate:
/// [`MovementSystem::retail_ground_enabled`], baked into
/// `TransitionGates::retail_ground`.
///
/// `true` (DEFAULT): retail ground movement — cliffs refuse/slide, downhill
/// sticks, lips block/slide, jump clears them.
/// `false` / `?retailGround=off`: the pre-2026-07-02 behavior (climbable
/// cliffs, airborne-flicker downhill, emergent edge behavior).
const USE_RETAIL_GROUND: bool = true;

/// TIER-3 (2026-07-28) — WORLD-FRAME OUTDOOR TERRAIN CONTACT PLANE. The single
/// root cause behind three separately-filed movement defects (COL-16 sustained-
/// push edge leak, COL-17 jump climb-ratchet, stationary `isOnGround` flicker).
///
/// `cell_terrain_polys` builds the outdoor terrain triangles in the cell's
/// LANDBLOCK-LOCAL frame, and `SceneObjCell::find_terrain_collisions` rebased the
/// swept sphere into that frame before calling `OBJECTINFO::validate_walkable`.
/// That call is correct (the distance and push-out are frame-invariant when both
/// operands share a frame), but `COLLISIONINFO::set_contact_plane` STORES the
/// plane it was handed — so the stored terrain `contact_plane.d` stayed landblock-
/// local while every downstream consumer treats stored planes as WORLD (the bridge
/// builds `begin_pos`/`end_pos` from `WorldPosition::global_coords()`). At a real
/// landblock origin (e.g. `0xADB1` ⇒ (33216, 33984)) that is a ~1e4 m error, so
/// three retail mechanisms silently never fired outdoors:
///   1. `validate_transition` BRANCH-A contact restore (acclient.c:312223-312254)
///      — retail's contact PERSISTENCE across a refused step. Its absence is
///      COL-16: the precipice stop holds only while the driver's own `edge_held`
///      latch happens to fire, and the first slice that reaches the
///      step-down-retest arm with no contact plane ends contact-less ⇒
///      `begin_fall` ⇒ ballistic.
///   2. `adjust_offset`'s penetration push-out AND its slope projection
///      (acclient.c:311941-311979) — the entry contact seed could never mark
///      `near`, so `init_contact_plane` never ran and the offset was never
///      projected along the ground. That is COL-17's climb: with no plane, an
///      airborne mover's frozen launch velocity drove straight into the cliff face
///      and `validate_walkable`'s `!ON_WALKABLE` push-out lifted the sphere out of
///      it, ~`run_speed · tanθ` of Z per second.
///   3. the cross-frame `world.player.last_contact_plane` echo on a ZERO-OFFSET
///      slice (`calc_num_steps == 0` never runs `validate_transition`, so retail
///      relies entirely on the `get_object_info` seed). That is the stationary
///      `isOnGround` flicker: a standing mover's slice ended with no contact plane
///      ⇒ `grounded == false` ⇒ `begin_fall`, then gravity re-landed it next slice.
///
/// ONE feature, TWO carriers (the [`USE_RETAIL_GROUND`] shape): this const plus
/// the `?terrainPlaneFrame=off` URL flag
/// ([`MovementSystem::terrain_plane_frame_runtime`]). Effective predicate:
/// [`MovementSystem::terrain_plane_frame_enabled`], baked into
/// `TransitionGates::world_frame_terrain_plane`. Reachability:
/// `__diag.collision.residency().terrainPlaneFrameArmEvals` (bumped UNCONDITIONALLY
/// at the site, outside the gate).
///
/// `true` (DEFAULT): stored terrain planes are world-frame; contact persistence,
/// plane projection and the zero-offset contact echo all work outdoors.
/// `false` / `?terrainPlaneFrame=off`: the pre-2026-07-28 landblock-local store.
const USE_WORLD_FRAME_TERRAIN_PLANE: bool = true;

/// TIER-3 (2026-07-28, COL-17) — retail `CPhysicsObj::check_contact`
/// (acclient.c:316536) for AIRBORNE entry contact, in place of the vertical-arc
/// proxy. The proxy (`!descending && N.z > 0`) exists because retail GROUND
/// locomotion is animation-driven — the physics velocity is ~zero, so retail's
/// `v · N > 2e-4` effectively only fires on the jump/launch v_z. That reasoning
/// does not extend to the AIR: there our integrator carries a real physics
/// velocity (`current_planar_velocity` + `vertical_velocity`), and the proxy is
/// direction-blind — a jump arc aimed at a cliff face reads "moving away" on the
/// way up from a face it is driving straight INTO (retail's dot is strongly
/// negative there). Dropping CONTACT on those slices is what left `adjust_offset`
/// with no plane to project along in COL-17.
///
/// Carrier: `?airborneContact=off` ([`MovementSystem::airborne_check_contact_runtime`]).
/// `true` (DEFAULT): airborne entries use retail's exact velocity dot.
/// `false`: the vertical-arc proxy for airborne too (pre-2026-07-28).
const USE_AIRBORNE_CHECK_CONTACT: bool = true;

/// TIER-3 (2026-07-28, COL-17) — ON_WALKABLE, not the landing allowance, decides
/// GROUNDED. Two sites: the settle-land hover-snap in `faithful_bridge` (which
/// grounded a mover on anything up to cos 85°) and the jump release gate in
/// [`MovementSystem::execute_jump_release`] (which asked only `!is_airborne`).
/// Retail keeps the thresholds distinct — `z_for_landing` (0.0871557) says whether
/// you may STOP FALLING on a face, `floor_z` (0.66417415) says whether you are ON
/// WALKABLE ground (`SetPositionInternal`, acclient.c:322598-322604) — and
/// `CMotionInterp::jump_is_allowed` requires BOTH transient bits
/// (`(v7 & 1) && v7 & 2`, acclient.c:343941), i.e. CONTACT *and* ON_WALKABLE.
/// Landing on a 55° cliff face is legal; being grounded on it, and jumping off it,
/// is not — that combination is COL-17's ratchet.
///
/// Carrier: `?walkableGround=off` ([`MovementSystem::walkable_landing_ground_runtime`]).
/// `true` (DEFAULT): steep faces give contact, never ground, and never a jump.
/// `false`: the pre-2026-07-28 LANDING_Z grounding + bare `!is_airborne` jump gate.
const USE_WALKABLE_LANDING_GROUND: bool = true;

/// R1 motioninterp-1 (2026-10-08) — the jump LAUNCH planar velocity is
/// retail's `CMotionInterp::get_leave_ground_velocity`, on BOTH release arms.
/// `CMotionInterp::jump` → `set_on_walkable(0)` → `MovementManager::
/// LeaveGround` → `CMotionInterp::LeaveGround` (acclient.c:344457-344489)
/// runs `get_leave_ground_velocity` + `set_local_velocity` for EVERY jump;
/// that is `get_state_velocity` (magnitude capped at `4.0 × run_rate`,
/// :343539-343594) plus `get_jump_v_z`, and its physics-velocity fallback
/// (:343826) needs `|vz| < 0.0002` too, so a jump never takes it.
/// `ClientCombatSystem::DoJump` packs the resulting local physics velocity
/// (:408178-408191), so the JumpPack carries the capped vector as well.
///
/// Holtburger launched the charged arm with the UNCAPPED ground form and the
/// common arm with the realized integrator velocity — a running diagonal jump
/// 7.3% hot (8.48 vs 7.90 m/s at the rig's rate), a no-key jump during a
/// residual slide carrying the slide, and a slope/wall jump using the
/// collision-reduced velocity.
///
/// Applies when the active drive is MANUAL (held keys, idle included); an
/// autonomous MoveTo drive, or missing pose/capabilities, keeps the legacy
/// arms. Carrier: `?jumpLaunchCap=off`
/// ([`MovementSystem::jump_launch_cap_runtime`]) restores both legacy arms.
const USE_JUMP_LAUNCH_CAP: bool = true;

/// R1 motioninterp-2 (2026-10-08) — retail's weenie `CanJump` gate
/// (`CACQualities::CanJump` = `load < 2.0`, acclient.c:442878-442884) at
/// BOTH ends of a jump: press (`charge_jump`, :343845-343879, before the
/// position check — the charge never starts) and release
/// (`jump_charge_is_allowed`, :343318-343339 → `jump_is_allowed`).
/// Error 73, scroll text "You are too encumbered to jump!".
/// Carrier: `?jumpLoadGate=off` ([`MovementSystem::jump_load_gate_runtime`])
/// restores the permissive `can_jump: true` seam.
const USE_JUMP_LOAD_GATE: bool = true;

/// death-1 (R2 2026-10-08) — retail `CommandInterpreter::PlayerIsDead`
/// (acclient.c:717695-717705: the interpreted `forward_command == Dead`)
/// gates input: `MovePlayer` (:717828-717833) answers a dead player's key
/// with `LoseKeyboardFocus` + `SetAutoRun(0,0)` and returns, and
/// `TakeControlFromServer` (:716934-716940) refuses. The interpreted Dead
/// comes from the server's non-autonomous `UpdateMotion`
/// (`PlayerState::server_forward_dead`). Retail ALSO runs
/// `LoseControlToServer` on every such motion (SmartBox dispatch,
/// :392779-392781 / :392827-392828), so `controlled_by_server` is always set
/// while dead; the interpreter lane mirrors that (see
/// [`MovementSystem::local_player_dead_gated`]) — without it the dead
/// `LoseKeyboardFocus → ApplyCurrentMovement → MovePlayer` chain would
/// recurse. Carrier: `?deadInputGate=off`
/// ([`MovementSystem::dead_input_gate_runtime`]) restores the pre-fix
/// seam (`PlayerIsDead` never true).
const USE_DEAD_INPUT_GATE: bool = true;

/// (2026-07-02, mechanism replaced 2026-07-03) — retail MOVEMENT-AUTONOMY
/// arbitration (the cast-movement feel: slidecast / fastcast / "fighting
/// the cast"). The engine is retail's `last_move_was_autonomous` LATCH,
/// not a timed gesture window:
///
/// - The latch is LOWERED from the WIRE: `SmartBox::SetObjectMovement`
///   (acclient.c:311185-311193) stamps it with the message's autonomous
///   flag before unpacking — and for the LOCAL player only accepted
///   NON-autonomous messages reach the unpack (autonomous echoes skip
///   both), so the wire only ever lowers it. ACE plays cast windups /
///   gestures / MoveTo directives as non-autonomous `UpdateMotion`.
/// - The latch is RAISED by every fresh local motion command — retail
///   `CPhysicsObj::DoMotion` (:317325) / `StopMotion` (:317364) — i.e.
///   any manual-input EDGE (press OR release; identical re-sends are not
///   edges, matching the edge-driven `CommandInterpreter` stacks
///   :717102/:717429 where a held key never re-fires) and a successful
///   jump release (`ClientCombatSystem::DoJump` autonomous branch
///   :408146; `LeaveGround` re-applies movement, :344457).
/// - The per-slice drive dispatches on it — retail
///   `CMotionInterp::apply_current_movement` (:344305):
///   `latch ? apply_raw_movement : apply_interpreted_movement`. While
///   LOW, the INTERPRETED (server-echo) state drives: the gesture
///   occupies the single forward slot (`RawMotionState::ApplyMotion`
///   default arm :332890, interpreted mirror :332759) at zero
///   locomotion, so forward dies; sidestep/turn are INDEPENDENT slots
///   (:344147 drives each separately) and keep flowing — slidecast.
///   Held keys stop driving until the next edge — fastcast's
///   tap-to-break and the "fight to move forward" metronome.
///
/// NO hard root is added — the server's fizzle circle (ACE
/// `Windup_MaxMove`) stays server-side.
///
/// ONE feature, TWO carriers: this const (native default) + the
/// `?castMove=off` URL flag ([`MovementSystem::cast_move_runtime`]).
/// Effective predicate: [`MovementSystem::cast_move_enabled`].
///
/// `true` (DEFAULT): the latch governs the drive dispatch per retail.
/// `false` / `?castMove=off`: raw input always drives (pre-2026-07-02).
const USE_CAST_MOVE: bool = true;

/// (2026-07-03, mage-PvP strafecast) — HELD sidestep/turn survive the
/// local player's non-autonomous GENERAL motion stomps (the slidecast
/// strafe dance vs vanilla ACE).
///
/// ACE broadcasts every cast gesture back to the CASTER as a
/// non-autonomous General `UpdateMotion` whose sidestep/turn axes are
/// EMPTY — NPK: one full stomp per windup (`EnqueueMotionMagic`,
/// `WorldObject_Networking.cs:1078-1093`, ignores `persist_movement`);
/// PK/FastTick: one stomp at windup start (`EnqueueMotionAction`
/// :1231-1273, forward=Ready + gestures as actions) plus the cast
/// gesture (`EnqueueMotion` castGesture arm) and the FinishCast return.
/// Each stomp reaches `move_to_interpreted_state` and zeroes the
/// interpreted sidestep/turn, so a HELD strafe dies at every echo and
/// the retail strafecast ("locked into strafing, dancing left-right
/// while the cast plays") is impossible — the community's "slidecasting
/// is completely fixable that ACE refuses to". (This note used to say
/// retail servers never re-stomped the caster because the gesture was
/// client-authored; the decomp says otherwise — see the 2026-10-11
/// paragraph below: the gesture is server-sent in retail too.)
///
/// ON: after a General (case-0) stomp for the LOCAL player, the
/// currently-held manual sidestep/turn are re-applied onto the
/// interpreted axes — EXACTLY the axis set ACE's own opt-in
/// `Motion.Persist` carries (`Entity/Motion.cs:162-166`, the
/// `persist_movement` server dial, default false and NOT wired into the
/// magic path — `PropertyManager.cs:575`). Forward is NEVER re-applied:
/// the gesture owns the single forward slot and held-W stays dead until
/// a fresh forward EDGE ([`USE_CAST_MOVE`]'s core, retail :332759).
///
/// ONE feature, TWO carriers: this const (native default) + the
/// `?slideCast` URL flag ([`MovementSystem::slide_cast_runtime`]).
/// Effective predicate: [`MovementSystem::slide_cast_enabled`].
///
/// ADJ-8 (2026-07-04) flipped the default to `false` (the burst) per the
/// user's ruling "slideCast=off feels more authentic however there are
/// some catches", on the client-authored-gesture premise.
///
/// Cast-movement fix 1 (2026-10-11) — DEFAULT FLIPPED BACK to `true` (user
/// ruling on the PvP "rookie cast": "yes for all three"). The decomp shows
/// the premise above was wrong: retail's cast gesture is SERVER-sent too
/// (`ClientMagicSystem::CastSpell` only sends `Event_CastTargetedSpell` /
/// `Event_CastUntargetedSpell`), and `move_to_interpreted_state` copies the
/// message's forward/sidestep/turn wholesale (acclient.c:344372). Retail
/// strafe-casting worked, so retail's echoes must have carried the caster's
/// own sidestep/turn (inferred — the retail server is not in the decomp);
/// ACE's carry none. Re-applying the held axes onto each
/// echo is therefore the retail-parity shape, and the slide techniques (hold
/// strafe + turn + back + forward, tap a key) depend on it.
///
/// Cast-movement decision (2026-10-11, later the same day) — the BROWSER
/// default is OFF again (`?slideCast=on` opts in), paired with
/// `?castTakesControl` default ON. The owner's account of retail ("when you
/// hit w once, it kind of helps free up movement for the slide from side to
/// side; twice … you start running forward") is retail's lock-and-revive:
/// every applied self UpdateMotion runs `LoseControlToServer`
/// (acclient.c:392828 → :716832), the held keys stay in the CommandLists
/// paused, and a fresh press runs `TakeControlFromServer` →
/// `ApplyCurrentMovement` (:716934), reviving the whole held pattern. This
/// carrier keeps the held axes moving through the echo instead, so nothing
/// locks; combined with the release deferral it was the stuck slide.
/// Keys held from before the cast press are cleared by the cast's
/// `MaybeStopCompletely` (:717557) in both shapes.
///
/// This native const stays `true` (carrier split, the `USE_RETAIL_QUANTUM`
/// precedent): the native suite keeps its baseline, and the cast-movement
/// harness (`run_slide`) installs the browser pair explicitly.
///
/// `true` (native DEFAULT): held strafe/turn ride through cast-gesture
/// stomps. `false` (browser default) / `?slideCast=off`: the bare stomp
/// (the slide locks per echo; a press revives it under
/// `?castTakesControl`).
const USE_SLIDE_CAST: bool = true;

/// (2026-07-12, WS04 S3a) — `?castHoldReclaim`: while a KNOWN local cast
/// chain is in flight, the FU-A `use_time` reclaim keeps the FORWARD slot
/// dead across the WHOLE chain instead of reviving held-W per-windup-node.
///
/// The leak: for a TARGETED cast the server's turn-to-target
/// (`Player_Magic.cs` `Rotate`/`TurnTo_Magic`) sets `local_server_controlled`,
/// so FU-A is LIVE; each windup node holds `player_motions_pending` for its
/// authored length then drops it, and the very next `use_time` pump reclaims
/// control WITHOUT a fresh edge and re-drives the held forward substate head
/// (`command_interpreter.rs::apply_current_movement`) — held-W revives in the
/// gap before the next windup stomp re-lowers the latch. Multi-windup ⇒
/// multiple revive windows ⇒ net forward travel.
///
/// Strafe/turn still reclaim (slidecast untouched — orthogonal to
/// [`USE_SLIDE_CAST`]); a jump clears the lock (retail `LeaveGround`
/// re-applies held movement, acclient.c:344457/:344484); a fresh FORWARD
/// edge is untouched (fastcast anim-break preserved — the edge path never
/// arms the lock, only the edgeless `use_time` reclaim is gated). Signal
/// source: the JS chain stamps `SessionHandle::noteLocalCastWindow(active)`.
///
/// ONE feature, TWO carriers: this const (native default) + the
/// `?castHoldReclaim=on` URL flag ([`MovementSystem::cast_hold_reclaim_runtime`]).
/// Effective predicate: [`MovementSystem::cast_hold_reclaim_enabled`].
///
/// `true` (DEFAULT since 2026-10-07): hold the forward slot dead across the
/// whole cast — the window now runs from OUR cast request to the server's
/// UseDone ([`MovementSystem::note_cast_request_sent`] /
/// [`MovementSystem::note_use_done`]) as well as the JS chain stamp. User
/// ruling: "pressing w shouldn't cancel a cast". Under ACE's PK physics
/// (`Player.FastTick` = PK/PKLite) every revived metre counts against
/// `Windup_MaxMove` 6 m and ends in "Your movement disrupted spell
/// casting!" + fizzle (Player_Magic.cs DoCastSpell_Inner).
/// Press path (2026-10-11): with `?castTakesControl` every cast echo hands
/// control to the server, and retail's press reclaim (`TakeControlFromServer`
/// → `ApplyCurrentMovement`, acclient.c:716934/:717027) replays a held W, so
/// a turn/strafe/Shift tap mid-cast lunged forward. The same scoped lock now
/// wraps that reclaim for a press OFF the forward axis
/// (`command_interpreter.rs::handle_keyboard_command`); a W/S press itself is
/// untouched.
/// `false` / `?castHoldReclaim=off`: the per-windup forward revival.
const USE_CAST_HOLD_RECLAIM: bool = true;

/// SLOW-RUN (2026-10-11) — `?castLockRevive`: the window END of
/// [`USE_CAST_HOLD_RECLAIM`]. The lock's own design revives a held W "later (a
/// fresh forward edge or window end)", but only the fresh edge was ever
/// built. With `?castTakesControl` the cast's last echo (FinishCast's Ready,
/// before the UseDone) takes control, the `use_time` reclaim runs under the
/// lock and keeps the held W dead, and nothing re-applies it after the
/// UseDone: the player holds W and does not run, or (W + strafe) only
/// strafes, until the next fresh press. Retail has no lock, so its post-cast
/// reclaim re-applies the held W (`ApplyCurrentMovement`, acclient.c:717027).
/// ON: the first tick after the lock scope closes, with control the
/// player's, re-applies the current movement
/// (`CommandInterpreter::revive_forward_after_cast_lock`).
///
/// ONE feature, TWO carriers: this const (native, OFF — carrier split, so the
/// native cast suite keeps its baseline) + the browser's `?castLockRevive`
/// (DEFAULT ON, `=off` escape; [`MovementSystem::cast_lock_revive_runtime`]).
const USE_CAST_LOCK_REVIVE: bool = false;

/// (2026-10-07) — `?castMoveLock`: while one of OUR cast requests is
/// outstanding (CastTargetedSpell / CastUntargetedSpell sent → the server's
/// UseDone), a FRESH forward / backward key press is held back and replayed
/// the moment the cast resolves, so pressing W never breaks a cast (user
/// ruling, 2026-10-07). Retail's client never cancels a cast on movement
/// (ClientMagicSystem keeps no cast state; only the server ends a cast,
/// UseDone → `m_cBusy--`, acclient.c:401924) — but a forward press evicts
/// the cast gesture from the forward slot, and against ACE's PK physics the
/// run that follows fizzles the spell past `Windup_MaxMove` 6 m. Turning and
/// strafing are untouched (slidecast). Release edges of a held-back press are
/// swallowed with it; a key pressed BEFORE the cast releases normally.
///
/// DEFAULT FLIPPED OFF 2026-10-10 (user ruling: "we should be able to press w
/// to try and run forward while we cast a spell" — PvP fastcasting). Retail
/// and OpenAC send the press: `HandleKeyboardCommand` takes control back from
/// the server and the MoveToState goes out at once (acclient.c:717298 /
/// :717320; OpenAC `PlayerMovementController.Update` →
/// `TakeControlFromServer`). Under ACE's PK physics that forward command
/// interrupts the cast gesture on the server's body, its MotionDone fires
/// early and the spell launches (Player_Magic.cs `HandleMotionDone_Magic`,
/// the `/castmeter` "cast efficiency") — the lock made that impossible. The
/// anim-break that used to make W look like a cancel stays off
/// (`?castAnimBreak`), and `?castHoldReclaim` still keeps a HELD W from
/// re-driving between gestures without a fresh press.
///
/// `false` (DEFAULT): pass through. `true` / `?castMoveLock=on`: hold back.
const USE_CAST_MOVE_LOCK: bool = false;

/// Input actions the cast move lock holds back: MovementForward (0x29) and
/// MovementBackup (0x2A) — the forward-slot axis (`HandleKeyboardCommand`
/// ids, `on_action`'s dense `InputAction - 0x29` switch).
const CAST_MOVE_LOCK_ACTIONS: [u32; 2] = [0x29, 0x2A];

/// Safety cap on an outstanding cast with no UseDone (lost packet, a
/// server path that never answers) — OURS, so the lock can never wedge
/// movement. ACE's longest cast (turn + 10 windups + cast gesture + recoil
/// at CastSpeed 2.0) is well under this.
const CAST_MOVE_LOCK_MAX: Duration = Duration::from_secs(10);

/// Movement-port WAVE 1 step 4 (2026-07-03) — the retail
/// `CommandInterpreter` INPUT LANE master gate (the strangler flag).
///
/// OFF (rollback arm — NOT the default; the const below ships `true`):
/// the existing input lane (`setMovementInput` →
/// `ManualSet` → castMove/slideCast) runs byte-identical — the
/// live-validated strafecast behavior is the regression floor
/// (docs/HANDOFF-physics-parity-mage-pvp-2026-07-03.md session 2).
/// ON (`?cmdInterp=on`): key edges arrive as input-action ids →
/// [`QueuedDriveCommand::KeyEdge`] → the unified
/// [`super::command_interpreter::CommandInterpreter`] (per-axis
/// CommandLists, head-wins pop-through, FU-A TakeControl full re-apply,
/// FU-C silent releases — all INSIDE the interpreter; `?cmdInterp` IS
/// their gate, no separate flags).
///
/// Ownership handover while ON (the conflict contract —
/// docs/PLAN-cmdinterp-wave1-landing-2026-07-03.md, rows 1-14): exactly
/// ONE writer per state row; both lanes must never drive in the same
/// tick (debug-asserted in [`MovementSystem::tick`]).
///
/// DEFAULT FLIPPED ON 2026-07-03 (step-5 A/B green: all three local
/// protocol arms + the 1070 eye test — user ruling: "its decent").
/// `?cmdInterp=off` is the escape hatch back to the legacy lane; the
/// legacy carriers stay intact until the post-flip cleanup wave.
const USE_COMMAND_INTERPRETER: bool = true;

/// M7 — `ACCmdInterp::UITogglesRun` (acclient.c:435818 = PlayerModule option
/// bit 10). holtburger is run-by-default with Shift=walk, i.e. exactly
/// `ToggleRun == true`; constant until a player-options store exists.
///
/// ONE source: both the seam read
/// ([`SystemInterpreterSeams::ui_toggles_run`]) and the F2 base-gait
/// derivation ([`MovementSystem::interp_base_drive`]) read this const, so
/// the XOR that retail `CommandInterpreter::SetHoldRun` performs
/// (`hold_run != UITogglesRun`, acclient.c:716991) can never be evaluated
/// against two different options.
const UI_TOGGLES_RUN: bool = true;

/// Phase 3 Phase D (2026-06-28, Option C) — register each outdoor
/// building/static BSP into EVERY land cell its world AABB overlaps, not just
/// its home cell, so an off-center building can no longer be walked through from
/// a neighbor cell. Index-only deviation from retail: the swept-sphere driver +
/// `find_obj_collisions` stay byte-faithful — only the per-cell static index
/// (`holtburger_world::spatial::scene` `cell_static_physics_bsp`) is widened.
/// Read by the bake (WS7 `scene.rs` / WS8 `apps/holtburger-web/src/lib.rs`) via
/// [`MovementSystem::building_overlap_enabled`].
///
/// ONE feature, TWO carriers (mirrors [`USE_FAITHFUL_TRANSITION`]): this const
/// (native default) + a runtime carrier
/// ([`MovementSystem::building_overlap_runtime`], the `?buildingOverlap=off` URL
/// flag). Effective predicate: [`MovementSystem::building_overlap_enabled`].
///
/// `true` (DEFAULT, Phase D): full overlap registration — the off-center fix.
///
/// `false` / `?buildingOverlap=off`: register each static/building into its HOME
/// cell only = the exact retail home-cell-only behavior = the off-center
/// walk-through bug repro. This is the OFF arm of the drift A/B proof (off-center
/// building: overlap-on STOPS the mover, overlap-off WALKS THROUGH).
const USE_BUILDING_OVERLAP: bool = true;

/// F4-2 (bughunt 2026-06-09) — outdoor walkable-slope gate.
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): the legacy behaviour — outdoor grounded movement
/// snaps Z onto the bilinear terrain height for ANY rise with no slope test
/// (the `FLOOR_Z` walkable classifier was wired only into the INDOOR cell
/// triangle path), so a player can run straight up an arbitrarily steep
/// cliff/mountain face at full speed. The lateral clamp never blocks bare
/// terrain either, so nothing stops the climb. Retained as the default until
/// the gate is eye-tested on the 1070.
///
/// `true`: refuse to walk onto a terrain plane steeper than retail's
/// `FloorZ` (`holtburger_world::spatial::FLOOR_Z` = `0.664174`, ~48.4° from
/// horizontal — ACE `PhysicsGlobals.FloorZ`, `LandCell.FindEnvCollisions` →
/// `ObjectInfo.is_valid_walkable`). When a grounded outdoor step is UPHILL
/// (terrain Z above the feet) onto a face whose surface normal
/// ([`holtburger_world::WorldState::terrain_normal_at`]) has `z < FLOOR_Z`,
/// block the advance: revert the lateral move to the slice-entry XY (stop at
/// the cliff base) and skip the up-snap, so the player can't gain height onto
/// the cliff. Walking ALONG the base (destination terrain still walkable) is
/// unaffected. DEFERRED follow-ons (refinements, not the exploit): sliding
/// the residual along the slope contour instead of a hard stop (reuse
/// `edge_slide`), the retail slide-DOWN when already standing on a
/// non-walkable plane, feeding the terrain normal into `calc_friction` for
/// uphill slowdown, and the exact per-cell triangle SPLIT normal (the gate
/// uses the bilinear-gradient normal, faithful at the walkable cutoff).
const USE_TERRAIN_WALKABLE_GATE: bool = true;

/// F4-4 (bughunt 2026-06-09) — deep-water movement block.
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): the legacy behaviour — outdoor movement snaps Z to the
/// raw heightmap (the LAKEBED height for water cells) and never reads terrain
/// type, so a player runs straight across lake/ocean floors under the rendered
/// water plane; the world boundaries retail enforces with water (island
/// separation, moats) are absent. Retained as default until eye-tested.
///
/// `true`: refuse to walk a grounded step INTO a fully-water 24 m cell
/// ([`holtburger_world::WorldState::is_entirely_water_cell_at`] — all four
/// corner vertices water-typed), mirroring ACE `LandCell.FindEnvCollisions`
/// (`EntirelyWater && !IsViewer && !IsMissile => TransitionState.Collided`).
/// The advance is reverted to the slice-entry XY (stop at the shoreline), the
/// same mechanism as the [`USE_TERRAIN_WALKABLE_GATE`] cliff refusal. DEFERRED
/// (documented follow-on): the partially-water wading-depth contact-plane raise
/// (`ObjectInfo.ValidateWalkable` `+ waterDepth`) — this pass only hard-blocks
/// EntirelyWater cells. Needs a wasm rebuild + 1070 eye-test. Caveat to watch
/// in eye-test: only the GROUNDED step is gated (a jump arc over water is the
/// airborne branch, unblocked — correct), but a grounded player on an elevated
/// over-water static (a bridge) would also be refused; such bridges over
/// EntirelyWater are rare in AC outdoor terrain (water = open ocean/lake) and
/// the outdoor solver already snaps grounded Z to the lakebed there.
const USE_WATER_COLLISION: bool = true;

/// FU-1 (eye-test 2026-06-11) — exclude wielded/parented child objects
/// from the player-vs-entity collision pass.
///
/// Retail removes a child from the world the moment it is parented:
/// `CPhysicsObj::set_parent` → `unset_parent` + `leave_world`
/// (`acclient.c:322965`), so a wielded weapon is never a collision
/// candidate. ACE mirrors this (`PhysicsObj.set_parent` →
/// `leave_world()`, `PhysicsObj.cs:3827`) and additionally
/// short-circuits collision for any `Parent != null` object
/// (`PhysicsObj.cs:2187`). Wielded weenies carry neither `ETHEREAL`
/// nor `IGNORE_COLLISIONS`, so `is_collidable()` alone admits them;
/// our entities keep their `world.entities` membership after a
/// ParentEvent (`handlers/inventory.rs` sets `physics_parent_id`),
/// leaving a just-equipped weapon as a collider centred on the player
/// — which zeroes the lateral delta and pins the player in place.
/// `true`: skip any entity with `physics_parent_id` set, mirroring the
/// retail `Parent != null` exclusion.
const SKIP_PARENTED_ENTITY_COLLISION: bool = true;

/// 2026-06-02 indoor floor-pop fix — gate the ramped/multi-level
/// floor-Z resolution in the `else` arm of
/// [`MovementSystem::advance_local_pose_for_manual_drive_slice`].
///
/// `true` (default): split the floor-Z snap into two sources. The
/// up-snap fires only on a *real* per-poly triangle floor
/// ([`holtburger_world::spatial::highest_floor_z_under`]); the cell
/// AABB's `min.z` is demoted to a last-resort *lower bound* that only
/// catches a player whose retained Z has dropped below the whole cell
/// (true fall-through). On a ramp/stair cell where
/// `highest_floor_z_under` returns `None` (XY in a tread seam, sparse
/// poly set, or an unbaked segment), the retained Z is preserved
/// instead of being yanked down to the cell minimum. Symmetric with the
/// friction contact-plane projection, which already treats "no per-poly
/// floor under me" (`floor_normal_under == None`) as "keep what I have"
/// via the `(0,0,1)` no-op fallback.
///
/// `false`: the pre-2026-06-02 behaviour — `highest_floor_z_under(...)
/// .or_else(|| aabb.min.z)` feeds a single combined `floor_z` into the
/// unconditional `pose.coords.z < floor + 0.005` up-snap, popping the
/// player to the cell's lowest floor whenever the per-poly query misses.
/// Retained for A/B comparison.
const USE_RAMP_FLOOR_SNAP_FIX: bool = true;

/// BSP collision PASS 1 (2026-06-02, DATA LA) — gate the faithful
/// physics-BSP narrow-phase blocking test in the indoor lateral-clamp
/// path of
/// [`MovementSystem::advance_local_pose_for_manual_drive_slice`].
/// SHIPS ON (const below is `true`); `?bspCollide=off` restores the
/// flat-triangle-bag solver
/// ([`holtburger_world::spatial::clamp_delta_against_cell_walls_dispatch`]).
///
/// `false` (rollback arm — NOT the default; the const below ships `true`): the indoor clamp is exactly the pre-2026-06-02
/// behaviour — per-poly flat-triangle wall clamp + cell-AABB
/// containment net. The physics BSP is parsed + plumbed into
/// `SpatialScene.cell_physics_bsp` regardless, but never consulted, so
/// flipping this on is a pure runtime switch with no re-bake.
///
/// `true`: AFTER the flat-tri clamp computes its `lateral_clamped`
/// (which already carries the slide/back-off the integrator needs as
/// the fallback), probe the AUTHORITATIVE physics BSP. Lower the player
/// capsule to ACE's two collision spheres (`NumSphere == 2`: low at
/// `feet + radius`, high at `head − radius`) at the FULLY-REQUESTED
/// (un-clamped) end pose and run the faithful
/// `BSPNode.sphere_intersects_solid` walk
/// (`external/ACE/Source/ACE.Server/Physics/BSP/BSPNode.cs:265-293` +
/// `BSPLeaf.cs:80-91`). If the BSP says the requested target is NOT
/// solid, take the full requested lateral move (the flat-tri bag was
/// over-clamping a passable opening); if it IS solid, keep the flat-tri
/// `lateral_clamped` slide result (the working solver's back-off /
/// slide stays the resolution mechanism — PASS 1 does not reimplement
/// the retail `Transition` slide/step state machine, see the DEFERRED
/// notes below). When the cell has no parsed BSP the probe no-ops and
/// the flat-tri result stands.
///
/// DEFERRED (NOT in this pass — needs the multi-pass Transition
/// stack): a faithful `BSPTree.find_collisions` that resolves the
/// final pose THROUGH the BSP (StepUp / SlideSphere / CollideObject
/// orchestration) rather than using the BSP only as a solid gate over
/// the flat-tri slide. See the module-doc DEFERRED block.
const USE_PHYSICS_BSP: bool = true;

/// B4 Tier-2 (2026-06-09): per-static physics-BSP push-out for OUTDOOR
/// statics. SEPARATE from `USE_PHYSICS_BSP` (indoor cells) on purpose —
/// the indoor-BSP authority question is unresolved, and entangling the two
/// gates would block this. When OFF (`?staticBsp=off`; the const below
/// ships `true`, so ON is the default) the static-collision path is
/// exactly the shipped Tier-1 coarse-AABB stop/slide; the per-static BSPs
/// are parsed + plumbed into `SpatialScene.statics_physics_bsp` regardless
/// but never consulted, so flipping this on is a pure runtime switch with
/// no re-bake. When ON: statics carrying a precise BSP are CEDED from the
/// coarse-AABB sweep (whose 8-corner bound stops the capsule short of thin
/// geometry like a tree trunk) to `resolve_static_bsp_pushout`, which runs
/// ACE `BSPTree.placement_insert` to push the capsule out of the true
/// solid. Push-out only: it resolves penetration each tick (fine at
/// walking speed, where the per-tick step is far smaller than a trunk
/// radius); the swept time-of-collision stop (`BSPTree.find_collisions`
/// + the Transition step/slide stack) that would stop a FAST move AT the
/// surface is the deferred Tier-2 follow-on, as is per-part BSP for 0x02
/// SetupModel statics. See the static-sweep block below.
const USE_STATIC_BSP: bool = true;

/// DAT-01 phase 2d (2026-07-27): collision against BAKED PROCEDURAL SCENERY
/// — the trees, rocks and bushes `holtburger-scenery-bake` emits into
/// `dist/scenery/*.jsonl`, which have never had any collision at all
/// (COL-01 "walk through trees" sev 1, COL-29 "rocks in paths don't block"
/// sev 2). Separate from `USE_STATIC_BSP` because the two feeds are
/// separate: that one is the `LandblockInfo` stab list, this one is the
/// procedural bake.
///
/// **DEFAULT OFF — and this is a deliberate deviation from the project's
/// default-on-no-eyetest-gate rule.** The rule's bar is "bare-default loads
/// + spawns + 0 errors", which this passes trivially; what it does NOT cover
/// is per-tick cost, and this arm adds a per-tick scan over a 13×13-ring
/// resident set that nothing has measured yet. Turning it on before the
/// measurement would ship an unmeasured frame-time regression to fix a
/// walk-through bug. Phase 4 measures on the 1070 (lateral-offset approach
/// at a known tree, plus a "can still walk through grass" negative test) and
/// flips this to `true` in the same change that records the numbers.
///
/// The data lands regardless of the gate:
/// `populateSceneryCollidersForLandblock` stages batches into
/// `SpatialScene::scenery_colliders` on every landblock load whether this is
/// `true` or `false`, so flipping it is a pure runtime switch with no
/// re-bake — and `__diag.collision.residency()` reports the resident counts
/// either way, which is what makes the phase-3 re-bake verifiable before the
/// arm is live.
///
/// When ON, the arm runs AFTER the static-BSP push-out and mirrors its
/// shape exactly: broad-phase AABB reject (the baked V3 `aabb_*` box) →
/// swept `CCylSphere` narrow phase → stop-and-slide, then a depenetration
/// pushout for the already-overlapping case.
const USE_SCENERY_COLLISION: bool = true;

/// CLAMP-ALONG-GROUND (2026-10-11) — `?clampAlongGround` (browser DEFAULT
/// ON, `=off` escape; native const ON). The post-transition scenery clamp
/// above (and the FU-3 entity clamp) correct the realized step in XY only and
/// leave z where the transition put it. On a slope that leaves a runner
/// pulled back by a trunk floating (uphill) or sunk (downhill) by
/// step × tanθ, every frame it pushes on the trunk:
/// `terrain_hop_runner_meeting_a_trunk_on_a_slope_stays_grounded` measured
/// feet +0.18 m above / −0.23 m below a 22–30° slope (owner: "the character
/// can kind of go in the air just a little tiny bit"). Retail collides
/// scenery INSIDE the transition, so its body always ends on the contact
/// plane. When on, a grounded slice's XY correction moves z along the
/// settled contact plane (`TransitionOutcome::contact_plane`). Since
/// 2026-10-18 this is the fallback: [`USE_CLAMP_REPLANT`] re-runs the clamped
/// slice through the transition first, which is exact across a terrain crease
/// where one plane is not.
const USE_CLAMP_ALONG_GROUND: bool = true;

/// CLAMP-REPLANT (2026-10-18) — `?clampReplant` (browser DEFAULT ON, `=off`
/// escape; native const ON). Retail collides scenery INSIDE the transition:
/// `CLandBlock::get_land_scenes` makes every tree and rock a `CPhysicsObj` in
/// its landcell (`makeObject` → `set_initial_frame` → `add_obj_to_cell`,
/// acclient.c:352707-352714) and `CObjCell::find_obj_collisions` resolves it
/// step by step, so a body a trunk stops is validated WHERE it stops
/// (`validate_walkable` / `step_down` on the plane under it). Ours clamps
/// after the transition, and `?clampAlongGround` carries z along the
/// transition's own contact plane — exact on one plane only. Across a terrain
/// crease between the transition's result and the clamped pose (a 0.2 s
/// quantum carries the body 3.6 m past a trunk) the feet ended 0.36 m in the
/// ground, lifted back out the next slice, or 0.17 m above it, dropped the
/// next slice: `terrain_hop_real_trees_on_hillsides`, 9 floats and 63 pops in
/// 1001 runs. When on, a grounded slice the post-transition clamps moved is
/// re-run through the transition from its start over the CLAMPED offset, so
/// the terrain, water and statics place the body there and its contact
/// plane, grounding and stationary-fall state come from that transition.
const USE_CLAMP_REPLANT: bool = true;
/// A post-transition XY correction shorter than this is none (the scenery
/// clamp backs off 1 mm from a contact).
const CLAMP_REPLANT_MIN_M: f32 = 1e-3;
/// A clamped offset shorter than this held the body where it began (pressed
/// head-on into a trunk): it stays planted there.
const CLAMP_REPLANT_HELD_M: f32 = 0.01;
/// The re-run must not carry the body further than the clamped offset by
/// more than this.
const CLAMP_REPLANT_SLACK_M: f32 = 0.01;

/// Terrain→EnvCell entry (2026-06-02): when ON (DEFAULT), the manual-
/// drive integrator flips the local player indoors the tick its capsule
/// enters a loaded EnvCell, instead of waiting for the server's
/// authoritative cell id — mirroring retail's client-local
/// `check_building_transit` (acclient.c:348110). Fixes walking through
/// cottage / dungeon shells from outdoors: cottages are EnvCells with no
/// outdoor building AABB, so the outdoor branch had nothing to clamp
/// against, and indoor collision is gated on `is_indoors()` (which keyed
/// off the server-stamped cell id). The membership data (`cell_bsp`) is
/// plumbed into `scene.cell_membership` regardless, so this is a pure
/// runtime gate. Kill-switch: set `false` to restore the pre-2026-06-02
/// server-only transition.
const USE_LOCAL_ENVCELL_ENTRY: bool = true;

/// 2026-06-02 outdoor building-wall edge/cliff-slide (Phase 6 follow-on):
/// gate for enabling edge-slide / cliff-slide on outdoor building AABB
/// walls, not just indoor cell polygon walls. When OFF (NOT the default —
/// the const below ships `true`) the
/// outdoor building clamp returns no wall normal and both stages stay
/// indoor-only, preserving the shipped solver's byte-identical behaviour.
/// When ON, the outdoor sweep's AABB face normal is captured into
/// `cell_wall_normal` (then `last_known_wall_normal`) so the refused
/// step-up slide and seam-skid fire outdoors too. See
/// `clamp_delta_against_buildings_with_normal`.
const USE_OUTDOOR_WALL_NORMALS: bool = true;

/// Physics deep-dive 2026-06-01 (gap 1) — bound + subdivide a raw
/// per-frame `dt` (seconds) into the integration-slice schedule,
/// mirroring ACE's `update_object` timestep gate
/// (`external/ACE/Source/ACE.Server/Physics/PhysicsObj.cs:4140-4190`).
///
/// Returns:
/// - `None` when `dt > HUGE_QUANTUM` — the whole frame is dropped (no
///   integration), so a multi-second hitch can't teleport a falling
///   player. (`PhysicsObj.cs:4169-4173`.)
/// - `Some(slices)` otherwise — a list of slice durations, each
///   `<= MAX_QUANTUM`, summing to (almost) `dt`: the frame is split
///   into `MAX_QUANTUM` slices with the sub-`MAX_QUANTUM` remainder
///   appended only when it exceeds `MIN_QUANTUM` (ACE floors the
///   remainder at 1/30 s and drops anything smaller —
///   `PhysicsObj.cs:4175-4186`). A frame shorter than `MIN_QUANTUM`
///   yields an empty schedule (nothing integrated this frame),
///   matching retail's 30 Hz physics gate.
///
/// Single source of truth for both the production loop in
/// [`MovementSystem::advance_local_pose_for_manual_drive`] and the
/// subdivision-count unit tests.
fn quantum_slices(dt_secs: f32) -> Option<Vec<f32>> {
    if dt_secs > HUGE_QUANTUM {
        return None;
    }
    let mut slices = Vec::new();
    let mut remaining = dt_secs;
    while remaining > MAX_QUANTUM {
        slices.push(MAX_QUANTUM);
        remaining -= MAX_QUANTUM;
    }
    if remaining > MIN_QUANTUM {
        slices.push(remaining);
    }
    Some(slices)
}

/// F1/F2 (physics parity 2026-07-03) — the RETAIL `update_object` slice
/// schedule (acclient.c:323123-323161; constants :784229/:784235), the
/// [`USE_RETAIL_QUANTUM`] shape. Returns `(slices, carry)`:
/// - `dt <= 0.0002` ([`PHYSICS_ENTRY_EPSILON`]): `(vec![], 0.0)` — time
///   CONSUMED, nothing integrated (:323123);
/// - `dt > 2.0` ([`HUGE_QUANTUM`]): `(vec![], 0.0)` — consumed, dropped
///   (:323127/:323145);
/// - `dt <= 0.2` ([`RETAIL_MAX_QUANTUM`]): `(vec![dt], 0.0)` — integrated
///   DIRECTLY as ONE quantum, no 1/30 floor on the direct path
///   (:323127 `goto LABEL_21`);
/// - else: 0.2 slices while remaining > 0.2, then the remainder is a
///   final slice iff > 1/30 ([`MIN_QUANTUM`]) else returned as `carry`
///   for the caller to bank (retail advances `update_time` only by the
///   consumed slices — :323146-323148).
///
/// `carry > 0.0` implies `slices` is non-empty (only the post-slicing
/// remainder banks), so a carrying caller can never starve.
fn retail_quantum_schedule(dt_secs: f32) -> (Vec<f32>, f32) {
    if dt_secs <= PHYSICS_ENTRY_EPSILON {
        return (Vec::new(), 0.0);
    }
    if dt_secs > HUGE_QUANTUM {
        return (Vec::new(), 0.0);
    }
    if dt_secs <= RETAIL_MAX_QUANTUM {
        return (vec![dt_secs], 0.0);
    }
    let mut slices = Vec::new();
    let mut remaining = dt_secs;
    while remaining > RETAIL_MAX_QUANTUM {
        slices.push(RETAIL_MAX_QUANTUM);
        remaining -= RETAIL_MAX_QUANTUM;
    }
    if remaining > MIN_QUANTUM {
        slices.push(remaining);
        (slices, 0.0)
    } else {
        (slices, remaining)
    }
}

/// Physics deep-dive 2026-06-01 (gap 3 follow-up: edge_slide Stage-1).
/// Resolve the lateral delta to apply when a grounded step-up was
/// REFUSED (the riser blocking the move was taller than the step-up
/// height).
///
/// - `lateral`: the full requested lateral move (un-clamped).
/// - `lateral_clamped`: the wall-clamped lateral move (what we'd apply
///   if we just stopped dead against the wall).
/// - `wall_normal`: the XY contact-plane normal surfaced by the wall
///   clamp (`None` when the clamp had no hit — e.g. the move was
///   blocked by entity collision or the AABB safety net, neither of
///   which exposes a wall normal yet).
/// - `allow_edge_slide`: the player's hydrated `AllowEdgeSlide` flag.
///
/// When [`USE_EDGE_SLIDE`] is on, `allow_edge_slide` is set, and a wall
/// normal is available, the blocked residual (`lateral -
/// lateral_clamped`) is projected onto the wall tangent and added back
/// to the clamped delta so the player skids along the wall instead of
/// stopping dead. Mirrors retail `SpherePath.StepUpSlide` →
/// `Sphere.SlideSphere` no-contact-plane branch (removes the into-wall
/// component). Otherwise returns `lateral_clamped` unchanged (retail's
/// "no EdgeSlide flag ⇒ just stop").
///
/// Cliff_slide Stage-2 (`USE_CLIFF_SLIDE`, ships ON): before the
/// Stage-1 single-plane slide, attempt the retail SEAM-skid when this
/// slice's wall (`wall_normal` = `N_new`) is a genuine WALL
/// (`N_new.z < FLOOR_Z`) AND a previously-tracked wall
/// (`last_known_wall_normal` = `N_last`) exists. The seam
/// [`holtburger_world::spatial::cliff_slide_residual_along_seam`]
/// (`Cross(N_new, N_last)`) redistributes the residual along the line
/// where the two non-coplanar walls meet — riding a concave corner
/// instead of stopping at the first wall. A degenerate seam
/// (near-parallel planes ⇒ `None`) or an absent `N_last` (first wall
/// this run) falls straight through to the Stage-1 single-plane slide,
/// so the Stage-2 path is a strict superset that only engages in the
/// two-wall wedge case. Mirrors retail `Transition.EdgeSlide` →
/// `CliffSlide` (`Transition.cs:276-279`).
fn edge_slide_refused_step_up(
    lateral: Vector3,
    lateral_clamped: Vector3,
    wall_normal: Option<Vector3>,
    last_known_wall_normal: Option<Vector3>,
    allow_edge_slide: bool,
) -> Vector3 {
    if !USE_EDGE_SLIDE || !allow_edge_slide {
        return lateral_clamped;
    }
    let Some(normal) = wall_normal else {
        return lateral_clamped;
    };
    // Residual = the portion of the requested move the wall clamp
    // removed.
    let residual = lateral - lateral_clamped;

    // Cliff_slide Stage-2 (opt-in): when a second non-coplanar wall is
    // tracked and this slice's contact plane is a WALL (not a steep
    // floor), skid the residual along the seam the two walls form. This
    // is the retail two-plane case; it shadows the Stage-1 single-plane
    // slide below and falls back to it on a degenerate/absent seam.
    if USE_CLIFF_SLIDE {
        if let Some(n_last) = last_known_wall_normal {
            // Retail's `EdgeSlide` only reaches `CliffSlide` when the
            // contact plane is a WALL (`ContactPlane.Normal.Z < zval`);
            // a steep-but-walkable floor takes the precipice/step-down
            // branch instead, which we do NOT implement here.
            let is_wall = normal.z < holtburger_world::spatial::FLOOR_Z;
            if is_wall {
                if let Some(seam_slide) = holtburger_world::spatial::cliff_slide_residual_along_seam(
                    residual, normal, n_last,
                ) {
                    return lateral_clamped + seam_slide;
                }
            }
        }
    }

    // Stage-1: slide the residual along the wall tangent (drop the
    // into-wall component) and add it onto the clamped delta.
    let slide = holtburger_world::spatial::slide_residual_along_wall_tangent(residual, normal);
    lateral_clamped + slide
}

/// G-6 / F4-2 follow-on (2026-06-11) — slide-along-contour for a REFUSED
/// uphill terrain step (the [`USE_TERRAIN_WALKABLE_GATE`] cliff refusal).
/// Retail doesn't stop dead at a too-steep face: the un-walkable contact
/// plane sheds the into-slope component and the walker skids along the
/// contour line (the same `Sphere.SlideSphere` tangent projection the
/// indoor edge_slide reuses). The contour "wall" is the face normal
/// projected to XY and normalized — the horizontal direction pointing
/// away from the slope; sliding the lateral move against it leaves
/// exactly the along-contour component.
///
/// Returns `None` when there is nothing useful to slide: a face with no
/// XY lean (degenerate for a refused face — `n.z < FLOOR_Z` implies a
/// strong XY component, but guard anyway) or a head-on approach whose
/// tangent component is negligible (the hard stop is then correct).
fn terrain_contour_slide(lateral: Vector3, terrain_normal: Vector3) -> Option<Vector3> {
    let n_xy_len =
        (terrain_normal.x * terrain_normal.x + terrain_normal.y * terrain_normal.y).sqrt();
    if n_xy_len < 1e-6 {
        return None;
    }
    let contour_wall = Vector3 {
        x: terrain_normal.x / n_xy_len,
        y: terrain_normal.y / n_xy_len,
        z: 0.0,
    };
    let slide = holtburger_world::spatial::slide_residual_along_wall_tangent(lateral, contour_wall);
    if slide.x * slide.x + slide.y * slide.y < 1e-10 {
        return None;
    }
    Some(slide)
}

#[derive(Debug, Default)]
struct MovementSequenceDiagnostics {
    last_force_position_sequence: Option<u16>,
    last_teleport_sequence: Option<u16>,
    last_server_control_sequence: Option<u16>,
}

impl MovementSequenceDiagnostics {
    fn record_force_position_sequence(&mut self, force_position_sequence: u16) {
        if let Some(old_seq) = self.last_force_position_sequence {
            if is_newer_u16(force_position_sequence, old_seq) {
                log::warn!(
                    "Server forced reposition (rubber band): force seq {} -> {}",
                    old_seq,
                    force_position_sequence
                );
            } else if force_position_sequence != old_seq {
                log::debug!(
                    "Ignoring stale forced reposition: force seq {} after {}",
                    force_position_sequence,
                    old_seq
                );
            }
        }

        self.last_force_position_sequence = Some(force_position_sequence);
    }

    fn record_autonomous_position_sequences(
        &mut self,
        teleport_sequence: u16,
        force_position_sequence: u16,
        server_control_sequence: u16,
    ) {
        match self.last_teleport_sequence {
            Some(old_seq) if is_newer_u16(teleport_sequence, old_seq) => {
                log::info!(
                    "Server-forced resync teleport epoch advanced: teleport seq {} -> {} (force seq {}, server-control seq {})",
                    old_seq,
                    teleport_sequence,
                    force_position_sequence,
                    server_control_sequence
                );
            }
            Some(old_seq) if teleport_sequence != old_seq => {
                log::debug!(
                    "Ignoring stale server-forced resync: teleport seq {} after {} (force seq {}, server-control seq {})",
                    teleport_sequence,
                    old_seq,
                    force_position_sequence,
                    server_control_sequence
                );
            }
            None => {
                log::info!(
                    "Tracking teleport sequence {} for autonomous resync (force seq {}, server-control seq {})",
                    teleport_sequence,
                    force_position_sequence,
                    server_control_sequence
                );
            }
            _ => {}
        }

        self.last_teleport_sequence = Some(teleport_sequence);
        self.last_force_position_sequence = Some(force_position_sequence);
        self.last_server_control_sequence = Some(server_control_sequence);
    }

    fn record_server_control_sequence(&mut self, server_control_sequence: u16) {
        match self.last_server_control_sequence {
            Some(old_seq) if is_newer_u16(server_control_sequence, old_seq) => {
                log::debug!(
                    "Server-controlled motion epoch advanced: {} -> {}",
                    old_seq,
                    server_control_sequence
                );
            }
            Some(old_seq) if server_control_sequence != old_seq => {
                log::warn!(
                    "Server-controlled motion reordered/stale: {} after {}",
                    server_control_sequence,
                    old_seq
                );
            }
            None => {
                log::debug!(
                    "Tracking server-controlled motion sequence: {}",
                    server_control_sequence
                );
            }
            _ => {}
        }

        self.last_server_control_sequence = Some(server_control_sequence);
    }
}

/// A3-D3-5 helper — stamp the retail leave-ground launch velocity into
/// the planar store at a walk-off-ledge `begin_fall` transition (all
/// three ledge sites: outdoor step-down Fall, legacy ledge heuristic,
/// indoor F4-1 step-down Fall). No-op unless
/// [`USE_LEAVE_GROUND_VELOCITY`]; the legacy default keeps the
/// trajectory-lock freeze byte-identical. Charged jumps never route
/// through here (`begin_jump` is the wasm Jump arm). Z stays owned by
/// the gravity arc.
fn stamp_leave_ground_velocity(
    world: &mut WorldState,
    heading: f32,
    state: MotionState,
    capabilities: &holtburger_world::SelfMovementCapabilities,
) {
    if !USE_LEAVE_GROUND_VELOCITY {
        return;
    }
    let mut velocity = leave_ground_velocity_for_state(
        heading,
        state,
        capabilities,
        world.player.current_planar_velocity,
    );
    velocity.z = 0.0;
    world.player.current_planar_velocity = velocity;
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PendingCmdInterpSend {
    pub drive: MotionState,
    pub substate: Option<u32>,
    pub actions: Vec<super::raw_state::RawAction>,
}

pub(crate) struct MovementSystem {
    sequence_diagnostics: MovementSequenceDiagnostics,
    queued_drive_commands: Vec<QueuedDriveCommand>,
    pending_transient_motion: Option<TransientMotionIntent>,
    pending_arrival_pose: Option<holtburger_common::position::WorldPosition>,
    pending_snap_facing: Option<f32>,
    active_drive: Option<ActiveDriveState>,
    server_motion_active: bool,
    last_server_motion_intent: Option<ServerMotionIntent>,
    suppress_frontend_autonomous_once: bool,
    server_controlled_projection: Option<ServerControlledProjection>,
    /// Track B1 — install time of the active server-controlled
    /// projection, used by [`reconcile_server_controlled_projection`] to
    /// abandon a projection that the server never closes out (no explicit
    /// Stop/Invalid arm arrived) after [`SERVER_PROJECTION_MAX_AGE`]. A
    /// MoveToObject installs no timeout of its own, so a dropped
    /// terminating packet would otherwise drive the player toward the
    /// target forever. `None` whenever no projection is installed.
    server_controlled_projection_installed_at: Option<Instant>,
    /// Belt-and-braces stale-null-cell watchdog (2026-07-21) — wall-clock
    /// (tick-`now`) timestamp of the first tick this session observed the
    /// local player's raw runtime body cell as `Guid::NULL` (or the body
    /// missing outright) with no intervening healthy tick. Cleared the
    /// instant the cell reads non-null again. See
    /// [`Self::reconcile_stale_null_cell`].
    cell_null_since: Option<Instant>,
    next_autonomous_position_heartbeat_at: Option<Instant>,
    /// Physics deep-dive 2026-06-01 (gap 4) — the pose + contact byte of
    /// the last AutonomousPosition packet we actually sent, used by the
    /// position-change gate (retail `last_sent_position` /
    /// `last_sent_contact_plane`). `None` until the first send.
    last_sent_autonomous_pose: Option<holtburger_common::position::WorldPosition>,
    /// The contact BYTE of the last sent AP — consulted only by the legacy
    /// (`?apRetailGate=off`) in-window branch.
    last_sent_autonomous_contact: Option<u8>,
    /// R1 outbound-1 (2026-10-08) — retail `last_sent_contact_plane`
    /// (acclient.c:718245): the stored contact plane at the last AP send,
    /// compared by the in-window branch under [`USE_AP_CONTACT_PLANE_RESEND`].
    last_sent_contact_plane: Option<holtburger_common::Plane>,
    /// R1 outbound-3 (2026-10-08) — the `world.player.force_position_sequence`
    /// value seen at the last send-phase check. A NEWER value means the
    /// server force-positioned us (ACE z-hack / PK snapback) and earns one
    /// immediate AP (retail `HandleReceivedPosition` → `SendPositionEvent`,
    /// acclient.c:145244-145248). `None` until the first tick.
    last_acked_force_position_sequence: Option<u16>,
    /// Phase 4 step 3.6 diagnostic — incremented every time the
    /// autonomous-position heartbeat or arrival sync fires. The wasm
    /// bundle reads this via [`MovementSystemHandle::heartbeats_sent`]
    /// to verify the heartbeat actually emits packets (server-side
    /// position updates are async + flushed lazily, so client-side
    /// observability is essential for debugging).
    pub(crate) heartbeats_sent: u32,
    /// A4-Q1 (2026-06-11) — the local player's retail
    /// `MotionTableManager` pending-animation queue
    /// (`acclient.h:31097-31104`; per-entity instances arrive with
    /// DESIGN.md Stage 3). Pumped per-tick under
    /// [`USE_MOTION_TABLE_QUEUE`] (ships ON → pumped; `?mtQueue=off` ⇒ inert).
    motion_table_manager: MotionTableManager,
    /// A3-D2 (2026-06-12) — the local player's `CMotionInterp`
    /// completion consumer: the pump routes the manager's `MotionDone`
    /// events into [`MotionInterp::motion_done`]
    /// (`acclient.c:317097` → `:339349` → `:343641-343676`). Same
    /// ships-ON gate; per-entity instances arrive with Stage 3.
    local_motion_interp: MotionInterp,
    /// A3-D3 (2026-06-12) — the per-entity `MovementManager` registry
    /// (retail: one `MovementManager` per `CPhysicsObj`; DESIGN.md
    /// STAGE 3 AMENDMENT "per-entity `my_run_rate`, no globals" — the
    /// F3-5 rule). Local player keyed by the player guid (its events
    /// arrive via `SelfServerControlledMotion`). Populated only under
    /// [`USE_UNPACK_MOVEMENT_SEMANTICS`]; pruned on
    /// `WorldEvent::EntityDespawned` in
    /// [`Self::apply_movement_world_events`] (growth bounded by entity
    /// count between prunes).
    movement_managers: HashMap<Guid, MovementManager>,
    /// A6-T1/T2 — runtime carrier of the `?unifiedTransition=on` URL
    /// flag (wasm recv-loop init calls
    /// `MovementSystemHandle::set_unified_transition`). OR'd with the
    /// [`USE_UNIFIED_TRANSITION`] const by
    /// [`Self::unified_transition_enabled`]. Default `false`.
    unified_transition_runtime: bool,
    /// Phase 3 B4 (2026-06-28) — runtime carrier of the Phase-B
    /// `?faithfulTransition=on` URL flag. OR'd with the
    /// [`USE_FAITHFUL_TRANSITION`] const by
    /// [`Self::faithful_transition_enabled`]. Default `false`.
    faithful_transition_runtime: bool,
    /// FU-3 (2026-07-20) — runtime carrier of the faithful-driver
    /// entity-collision arm. OR'd with the [`USE_FAITHFUL_ENTITY_COLLISION`]
    /// const by [`Self::faithful_entity_collision_enabled`]. Default `false`.
    faithful_entity_collision_runtime: bool,
    /// COL-DIAG (2026-08-04) — `?fu3Diag=on`. When set, the FU-3 entity
    /// clamp logs one line roughly every second describing the collider
    /// gather it actually saw. Exists because "creatures still walk through"
    /// could not be told apart from "the gather returned nothing" by reading
    /// the code: doors and creatures share the gather and the clamp, and only
    /// doors were observed blocking. Diagnostic only — never gates behaviour.
    fu3_diag_runtime: bool,
    /// Slice counter for the `fu3_diag_runtime` rate limit. `Cell` because
    /// the clamp runs under `&self` (same reason `SpatialScene`'s arm-eval
    /// probes are `Cell`s).
    fu3_diag_tick: std::cell::Cell<u32>,
    /// Bug 17 (2026-10-07): lines left for the `[ground-keep]` diagnostic
    /// (capped so a long hold at a lip cannot flood the console).
    ground_keep_logs: std::cell::Cell<u32>,
    /// Bug 17: lines left for the `[ground-loss]` diagnostic.
    ground_loss_logs: std::cell::Cell<u32>,
    /// Bug 19: lines left for the `[jump-pack]` diagnostic.
    jump_pack_logs: std::cell::Cell<u32>,
    /// SLOW-RUN (2026-10-11) — the always-on slow-run detector
    /// ([`crate::slow_run_diag`]), fed once per manual slice
    /// ([`Self::observe_slow_run_slice`]). Diagnostics only.
    slow_run: crate::slow_run_diag::SlowRunMonitor,
    /// SLOW-RUN — when our last AutonomousPosition went out (the
    /// `?apPlaneResend` floor and the detector's AP age).
    last_autonomous_position_sent_at: Option<Instant>,
    /// SLOW-RUN — when our last MoveToState went out.
    last_move_to_state_sent_at: Option<Instant>,
    /// SLOW-RUN — when the last accepted self UpdatePosition arrived (the
    /// echo that re-arms the retail leash, acclient.c:145209).
    last_self_position_echo_at: Option<Instant>,
    /// SLOW-RUN — when the last non-autonomous self UpdateMotion arrived, and
    /// its RunForward rate (`NaN` when it carried none).
    last_server_motion_at: Option<Instant>,
    last_server_motion_rate: f32,
    /// Phase 3 Phase D (2026-06-28) — runtime carrier of the
    /// `?faithfulOutdoor=off` URL flag. `None` = use the
    /// [`USE_FAITHFUL_OUTDOOR`] const default (ON); `Some(false)` forces the
    /// outdoor heightfield fallback (the A/B rollback escape); `Some(true)`
    /// forces it on. Combined by [`Self::faithful_outdoor_enabled`]. Default
    /// `None`.
    faithful_outdoor_runtime: Option<bool>,
    /// MoveTo refactor phase D — `?localMoveToMotion=off` runtime carrier
    /// over [`USE_LOCAL_MOVETO_MOTION`]. `None` = the const.
    local_moveto_motion_runtime: Option<bool>,
    /// Cast-movement fix 2 — `?retailMoveToCancel=off` runtime carrier over
    /// [`USE_RETAIL_MOVETO_CANCEL`]. `None` = the const.
    retail_moveto_cancel_runtime: Option<bool>,
    /// MoveTo refactor phase G — the local MoveTo's TargetManager voyeur
    /// (`holtburger_world::motion::target_voyeur`, `?targetVoyeur`).
    local_voyeur: Option<holtburger_world::motion::target_voyeur::TargetVoyeur>,
    /// Phase 3 Phase E1 / WS-D (2026-06-29) — runtime carrier of the
    /// `?stepUp=off` URL flag. `None` = use the [`USE_FAITHFUL_STEPUP`] const
    /// default (ON); `Some(false)` forces the pre-E1 stop-at-base behavior
    /// (the climb A/B rollback escape); `Some(true)` forces it on. Combined by
    /// [`Self::faithful_stepup_enabled`]. Default `None`.
    faithful_stepup_runtime: Option<bool>,
    /// (2026-06-30) — runtime carrier of the `?roofGrounding=off` URL flag.
    /// `None` = use the [`USE_OUTDOOR_STATIC_GROUNDING`] const default (ON);
    /// `Some(false)` forces the pre-2026-06-30 indoor-only grounded latch (the
    /// roof-grounding A/B rollback); `Some(true)` forces it on. Combined by
    /// [`Self::outdoor_static_grounding_enabled`]. Default `None`.
    outdoor_static_grounding_runtime: Option<bool>,
    /// Phase 3 Phase D (2026-06-28, Option C) — runtime carrier of the
    /// `?buildingOverlap=off` URL flag. `None` = use the
    /// [`USE_BUILDING_OVERLAP`] const default (ON); `Some(false)` forces
    /// home-cell-only registration (the retail-bug repro arm of the drift A/B).
    /// Combined by [`Self::building_overlap_enabled`]. Default `None`.
    building_overlap_runtime: Option<bool>,
    /// (2026-07-02) — runtime carrier of the `?retailGround=off` URL flag.
    /// `None` = the [`USE_RETAIL_GROUND`] const default (ON); `Some(false)`
    /// rolls the retail outdoor ground-movement port back (the A/B escape).
    /// Combined by [`Self::retail_ground_enabled`]. Default `None`.
    retail_ground_runtime: Option<bool>,
    /// TIER-3 (2026-07-28) — runtime carrier of `?terrainPlaneFrame=off`.
    /// `None` = the [`USE_WORLD_FRAME_TERRAIN_PLANE`] const default (ON).
    /// Combined by [`Self::terrain_plane_frame_enabled`].
    terrain_plane_frame_runtime: Option<bool>,
    /// TIER-3 (2026-07-28) — runtime carrier of `?airborneContact=off`.
    /// `None` = the [`USE_AIRBORNE_CHECK_CONTACT`] const default (ON).
    /// Combined by [`Self::airborne_check_contact_enabled`].
    airborne_check_contact_runtime: Option<bool>,
    /// TIER-3 (2026-07-28) — runtime carrier of `?walkableGround=off`.
    /// `None` = the [`USE_WALKABLE_LANDING_GROUND`] const default (ON).
    /// Combined by [`Self::walkable_landing_ground_enabled`].
    walkable_landing_ground_runtime: Option<bool>,
    /// physics-collision-2 (2026-10-13) — runtime carrier of
    /// `?setupPlayerBody=off`. `None` = the [`USE_SETUP_PLAYER_BODY`] const
    /// default (ON). Combined by [`Self::setup_player_body_enabled`].
    setup_player_body_runtime: Option<bool>,
    /// R1 motioninterp-1 (2026-10-08) — runtime carrier of `?jumpLaunchCap=off`.
    /// `None` = the [`USE_JUMP_LAUNCH_CAP`] const default (ON). Combined by
    /// [`Self::jump_launch_cap_enabled`].
    jump_launch_cap_runtime: Option<bool>,
    /// R1 motioninterp-2 (2026-10-08) — runtime carrier of `?jumpLoadGate=off`.
    /// `None` = the [`USE_JUMP_LOAD_GATE`] const default (ON). Combined by
    /// [`Self::jump_load_gate_enabled`].
    jump_load_gate_runtime: Option<bool>,
    /// R1 outbound-1/2/3 (2026-10-08) — runtime carrier of `?apRetailGate=off`.
    /// `None` = the [`USE_RETAIL_POSITION_EVENT_GATE`] const default (ON).
    /// Combined by [`Self::retail_position_event_gate_enabled`].
    retail_position_event_gate_runtime: Option<bool>,
    /// R1 outbound-1 part 2 — runtime override of
    /// [`USE_AP_CONTACT_PLANE_RESEND`] (test seam; no URL flag yet).
    ap_contact_plane_resend_runtime: Option<bool>,
    /// SLOW-RUN 2 (2026-10-21) — runtime carrier of `?apTravelResend=off`.
    /// `None` = the [`USE_AP_TRAVEL_RESEND`] const default (OFF).
    ap_travel_resend_runtime: Option<bool>,
    /// death-1 (R2 2026-10-08) — runtime carrier of `?deadInputGate=off`.
    /// `None` = the [`USE_DEAD_INPUT_GATE`] const default (ON). Combined by
    /// [`Self::dead_input_gate_enabled`].
    dead_input_gate_runtime: Option<bool>,
    /// F2 (2026-07-27) — runtime carrier of the `?serverMoveToDriver=off`
    /// URL flag. `None` = the [`USE_SERVER_MOVETO_DRIVER`] const default
    /// (ON); `Some(false)` sends server MoveTo 6/7 back down the
    /// `ServerControlledProjection` lane (the A/B escape). Combined by
    /// [`Self::server_moveto_driver_enabled`]. Default `None`.
    server_moveto_driver_runtime: Option<bool>,
    /// F2 follow-on (2026-07-27) — runtime carrier of the
    /// `?stickyIdleStep=off` URL flag. `None` = the
    /// [`USE_STICKY_IDLE_STEP`] const default (ON). Combined by
    /// [`Self::sticky_idle_step_enabled`]. Default `None`.
    sticky_idle_step_runtime: Option<bool>,
    /// STICKY-TRANSITION (2026-10-11) — runtime carrier of the
    /// `?stickyIdleTransition=off` URL flag. `None` = the
    /// [`USE_STICKY_IDLE_TRANSITION`] const default (ON). Combined by
    /// [`Self::sticky_idle_transition_enabled`]. Default `None`.
    sticky_idle_transition_runtime: Option<bool>,
    /// LANDING-BOUNCE (2026-10-11) — runtime carrier of `?landingBounce`
    /// (browser DEFAULT ON). `None` = the [`USE_LANDING_BOUNCE`] native
    /// const (OFF — carrier split). Combined by
    /// [`Self::landing_bounce_enabled`]. Default `None`.
    landing_bounce_runtime: Option<bool>,
    /// BOUNCE-ALONG-SLOPE (2026-10-11) — runtime carrier of
    /// `?bounceAlongSlope` (browser DEFAULT ON). `None` = the
    /// [`USE_BOUNCE_ALONG_SLOPE`] native const (OFF — carrier split). Combined
    /// by [`Self::bounce_along_slope_enabled`].
    bounce_along_slope_runtime: Option<bool>,
    /// `?clampAlongGround` (browser DEFAULT ON). `None` = the
    /// [`USE_CLAMP_ALONG_GROUND`] const; read by
    /// [`Self::clamp_along_ground_enabled`].
    clamp_along_ground_runtime: Option<bool>,
    /// `?clampReplant` (browser DEFAULT ON). `None` = the
    /// [`USE_CLAMP_REPLANT`] const; read by [`Self::clamp_replant_enabled`].
    clamp_replant_runtime: Option<bool>,
    /// F2 (2026-07-27) — the install-time speed resolution for the
    /// SERVER-commanded MoveTo currently on the driver (see
    /// [`ServerMoveToDrive`]). Cleared with the pursuit (arrival,
    /// cancel, target loss, or any local/JS drive that replaces it), so
    /// the S10 pursuit lane and JS autonomous drives keep their own
    /// speed policy.
    server_moveto_drive: Option<ServerMoveToDrive>,
    /// (2026-07-02) — runtime carrier of the `?castMove=off` URL flag.
    /// `None` = the [`USE_CAST_MOVE`] const default (ON); `Some(false)`
    /// disables the cast-gesture movement arbitration. Combined by
    /// [`Self::cast_move_enabled`]. Default `None`.
    cast_move_runtime: Option<bool>,

    /// (2026-07-12, WS04) — runtime carrier of the `?castHoldReclaim=on` URL
    /// flag. `None` = the [`USE_CAST_HOLD_RECLAIM`] const default (OFF);
    /// `Some(true)` holds the forward slot dead across a whole cast chain.
    /// Combined by [`Self::cast_hold_reclaim_enabled`]. Default `None`.
    cast_hold_reclaim_runtime: Option<bool>,
    /// SLOW-RUN (2026-10-11) — runtime carrier of `?castLockRevive` (browser
    /// DEFAULT ON). `None` = the [`USE_CAST_LOCK_REVIVE`] native const (OFF).
    /// Combined by [`Self::cast_lock_revive_enabled`].
    cast_lock_revive_runtime: Option<bool>,
    /// WS04 — set by the JS cast chain via [`Self::note_local_cast_window`];
    /// `true` from windup start to chain completion/fizzle/cancel. Read by
    /// the interpreter seam [`SystemInterpreterSeams::local_cast_forward_lock_active`].
    local_cast_window_active: bool,
    /// (2026-10-07) — cast requests WE sent that the server has not yet
    /// answered with a UseDone ([`Self::note_cast_request_sent`] /
    /// [`Self::note_use_done`]). Non-zero = a cast is in flight.
    cast_requests_pending: u32,
    /// When the oldest outstanding cast request was sent — the
    /// [`CAST_MOVE_LOCK_MAX`] watchdog's clock.
    cast_requests_since: Option<Instant>,
    /// [`USE_CAST_MOVE_LOCK`] — forward/backward presses held back while a
    /// cast is in flight, replayed (in press order) when it resolves.
    cast_lock_deferred_keys: Vec<u32>,
    /// `?castMoveLock=on` runtime carrier ([`USE_CAST_MOVE_LOCK`]).
    cast_move_lock_runtime: Option<bool>,

    /// `?slideCast=off` runtime carrier ([`USE_SLIDE_CAST`]) —
    /// [`Self::slide_cast_enabled`]. Default `None`.
    slide_cast_runtime: Option<bool>,
    /// `?cmdInterp=on` runtime carrier ([`USE_COMMAND_INTERPRETER`]) —
    /// [`Self::cmd_interp_enabled`]. Default `None` (OFF).
    cmd_interp_runtime: Option<bool>,
    /// Wave-1 step 4 — the unified retail input interpreter (dark lane).
    /// Lazily constructed at the first [`QueuedDriveCommand::KeyEdge`]
    /// (which only exists under `?cmdInterp=on`); `Option` so the
    /// interpreter can be moved OUT during dispatch while the seam
    /// borrows the rest of the system (the SC-15 borrow split).
    command_interpreter: Option<super::command_interpreter::CommandInterpreter>,
    /// Wave-1 step 5 (row 9) — MoveToState pulses queued by the
    /// interpreter seam's `send_move_to_state` (the seam is sync,
    /// `Session::send_action` is async — the same queue-then-flush
    /// pattern the pulse sends use). Each entry is the composed drive,
    /// forward substate, and one-shot actions at seam-call time;
    /// the tick flushes them in order through the
    /// M1 converter and stamps `note_server_motion_sent`, which is
    /// exactly what keeps the tick's own edge-detector silent for
    /// key-driven edges (one sender per edge, zero new suppression
    /// state).
    pending_cmd_interp_sends: Vec<PendingCmdInterpSend>,
    /// Track stamina exhaustion transitions to report exhaustion.
    was_exhausted: bool,
    /// Combat requests (attack / cast) that must reach ACE AFTER the
    /// MaybeStopCompletely MoveToState queued with them. Retail stops at
    /// press (`StartAttackRequest` acclient.c:408917) and sends the attack
    /// later (`ExecuteAttack` :408626); ACE's MoveToState handler cancels a
    /// pending MoveTo chain (`StopExistingMoveToChains`), so attack-THEN-stop
    /// on the wire silently cancels an out-of-reach melee swing.
    pending_post_stop_actions: Vec<GameAction>,
    /// Diagnostics/test counter — MoveToState motion pulses actually
    /// sent (the legacy edge-detector site AND the step-5 interpreter
    /// flush). The row-9 one-sender-per-edge contract is pinned on it.
    pub(crate) motion_state_pulses_sent: u32,
    /// Wave-1 step 5 (row 8) — a jump release queued by the interpreter
    /// seam's `do_jump(autonomous)` for the tick's async flush
    /// (`execute_jump_release` sends the Jump pack; seams are sync).
    pending_cmd_interp_jump_release: bool,
    /// Wave-1 step 5 (rows 12-13) — the interpreter-lane event stream
    /// for JS consumers: interpreter effects (forward-slot eviction,
    /// FU-A reclaims) + the installed drive per dispatched edge + jump
    /// refusals. Drained by [`Self::take_cmd_interp_events`] from the
    /// wasm TickMovement arm each tick; only interp-lane sites push, so
    /// flag-off (and the native cli) never accumulates.
    cmd_interp_events: Vec<CmdInterpEvent>,
    /// (2026-10-07) — the wire motion of the AUTONOMOUS drive this tick
    /// executed (a server TurnTo / MoveTo steer on the local MoveTo driver,
    /// a JS autonomous intent), `None` when none ran. Published to the
    /// local rig via [`Self::local_rig_motion_packed`]: retail issues those
    /// motions on the local player's OWN `CMotionInterp`
    /// (`MoveToManager::_DoMotion`, acclient.c:344753 — TurnRight/TurnLeft
    /// from `BeginTurnToHeading` :345507, the forward gait from
    /// `BeginMoveForward` :345415), so the rig steps through a server turn.
    /// Ours only animated keyboard input, so the avatar slid round in its
    /// idle pose.
    local_rig_autonomous_motion: Option<MotionState>,
    /// Physics-parity 2026-07-03 (dossier A F1/F2) — runtime carrier of
    /// the `?retailQuantum=on` URL flag. `None` = the
    /// [`USE_RETAIL_QUANTUM`] const default (OFF — the DECISIONS-A1-O5
    /// ruling stands); `Some(true)` runs the retail update_object slice
    /// schedule. Combined by [`Self::retail_quantum_enabled`]. Default
    /// `None`.
    retail_quantum_runtime: Option<bool>,
    /// Retail `CPhysicsObj::last_move_was_autonomous` — THE movement
    /// autonomy latch (see [`USE_CAST_MOVE`] for the full mechanism).
    /// LOWERED from the wire autonomous flag at the
    /// `SelfServerControlledMotion` consumption site
    /// ([`Self::note_server_authored_motion`], retail
    /// acclient.c:311185-311193); RAISED by every manual-input edge
    /// ([`Self::ingest_drive_command`], retail :317325/:317364) and a
    /// successful jump release. Read by
    /// [`Self::interpreted_movement_active`]. `false` at boot = the
    /// retail ctor (:319552); the first input edge raises it.
    last_move_was_autonomous: bool,
    /// FU5 (row 64) — set alongside every latch-raising local command
    /// edge; the next drive pump consumes it as retail
    /// `TakeControlFromServer` (acclient.c:716934-716953) when the
    /// scene's `local_server_controlled` flag is up.
    pending_take_control: bool,
    /// A14-I4 (W3+ S11, 2026-06-12) — the retail jump charge clock
    /// (`ClientCombatSystem` `jump_pending` / `buildStartTime`,
    /// acclient.c:407902-407916). Reached only via the wasm
    /// `?jumpParity=on` bridge (`jump_charge_commence` /
    /// `execute_jump_release` / `jump_charge_abort`); the legacy
    /// JS-clock path never touches it.
    jump_charge: JumpChargeClock,
    /// A2-P3 (2026-06-12, W3+ S9) — deferred `cancel_moveto` signal:
    /// the per-slice sticky step lives in the `&self` pose tails, so a
    /// sticky TIMEOUT is reported through this `Cell`; the next
    /// `tick()` (`&mut self`) consumes it and clears the
    /// server-controlled projection (ACE `StickyManager.ClearTarget →
    /// cancel_moveto`, StickyManager.cs:38-40). One-tick deferral,
    /// bounded; only ever set under
    /// [`holtburger_world::spatial::USE_STICKY_MANAGER`].
    sticky_timeout_pending: std::cell::Cell<bool>,
    /// A3-D3 driver (M4.5) — manual-cancel parity flag: a NON-IDLE
    /// `ManualSet` ingested this tick owes the local MoveTo driver a
    /// `CancelMoveTo(0x36)` (retail raw input cancels MoveTo:
    /// `CMotionInterp::apply_raw_movement` →
    /// `CPhysicsObj::cancel_moveto` →
    /// `MovementManager::CancelMoveTo(0x36)`, acclient.c:317421-317427
    /// → :339240-339246). Set in [`Self::ingest_drive_command`] (no
    /// world/guid access there), consumed by the
    /// [`USE_MOVETO_DRIVER`] shim. Inert without an active directive.
    manual_moveto_cancel_pending: bool,
    /// A14-I2 (W3+ S10, `?wasmPursuit=on`) — the last `ManualSet`
    /// motion state ingested, recorded UNGATED (pure bookkeeping, zero
    /// behavior change without pursuit intents). Restored as the
    /// active manual drive when a pursuit ends — the charge-end
    /// WASD-stomp fix: retail keeps manual movement and MoveTo on
    /// separate manager-arbitrated channels
    /// (`MoveToManager::PerformMovement` acclient.c:346123 /
    /// `MovementManager::CancelMoveTo` on raw input acclient.c:339240),
    /// so a held W survives a MoveTo's end; our legacy JS fake-WASD
    /// path zeroed it instead.
    last_manual_drive: Option<MotionState>,
    /// A14-I2 — pursuit entry commands queued by
    /// [`Self::ingest_drive_command`] (no world access there) and
    /// applied by [`Self::apply_pending_pursuit_commands`] inside
    /// `tick` (which has the world + the `MovementManager` registry).
    /// Order-preserving within a tick.
    pending_pursuit_commands: Vec<PendingPursuitCommand>,
    /// A14-I2 — true while a LOCAL pursuit installed through the S10
    /// input lane is steering. Used by the `ManualSet` ingest arm so
    /// an IDLE manual set (all keys released) is recorded but does NOT
    /// stomp the steering drive (retail: releasing keys does not abort
    /// a MoveTo — it runs until `CleanUpAndCallWeenie`,
    /// acclient.c:345171). Cleared on every pursuit end path.
    local_pursuit_engaged: bool,
    /// (2026-07-20) — the LOCAL MoveTo driver's stall-recovery state
    /// machine (see `stall_recovery.rs`). BOT-ONLY, not a retail port:
    /// when the autonomous Walk steer realizes near-zero displacement for
    /// several consecutive ticks (the indoor "wedge" — retail-faithful
    /// `slide_sphere` Blocked on an exactly-orthogonal input), this
    /// perturbs the steered heading off-bearing so the mover can shear off
    /// the blocking plane, mirroring how a live player escapes by
    /// jittering input. Manual WASD input never reaches this — only
    /// [`Self::drive_local_moveto`]'s `Walk` arm calls
    /// [`MoveToStallRecovery::poll`].
    moveto_stall: MoveToStallRecovery,
    /// A14-I3 (2026-06-12, `?retailRunKeys=on`) — the retail
    /// `CommandInterpreter::auto_run` state (acclient.h:35349; ctor
    /// zero-init acclient.c:717753). While set, the effective manual
    /// drive is forward+Run regardless of the held forward/backstep
    /// keys — retail `ApplyCurrentMovement` issues forward at
    /// `autorun_speed` with `hold_run=1` BEFORE ever consulting the
    /// SubstateList (acclient.c:717027-717064), and `NukeCommand`
    /// refuses to pop substate heads while `auto_run`
    /// (acclient.c:717472). Sidestep/turn lists still apply. Set ONLY
    /// via [`Self::set_auto_run`] (the wasm `setAutoRun` bridge, which
    /// JS calls only under the default-off URL flag) — default `false`
    /// = byte-identical legacy behavior. `autorun_speed` is not
    /// carried: retail defaults it to 1.0 (acclient.c:717756) and only
    /// the speed-argument command form (cmd 0x09000047 + float)
    /// changes it, which we don't surface.
    auto_run: bool,
    /// streaming-teleport-2 (2026-10-08 follow-ups) — NATIVE runtime only:
    /// a `PlayerTeleport` arrived and the destination pose has not been
    /// applied yet ([`Self::arm_teleport_hook`] /
    /// [`Self::fire_armed_teleport_hook`]). The wasm runtime fires the hook
    /// straight from its seq-matched TeleportArrived edge instead.
    teleport_hook_armed: bool,
}

/// One operation for the interpreter lane's shared ingest
/// ([`MovementSystem::ingest_interp_op`]).
#[derive(Debug, Clone, Copy)]
enum InterpOp {
    KeyEdge { action: u32, down: bool },
    MaybeStopCompletely,
    /// streaming-teleport-2 — `CommandInterpreter::PlayerTeleported`.
    PlayerTeleported,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum QueuedDriveCommand {
    ManualSet(MotionState),
    ManualPulse {
        state: MotionState,
        duration: Duration,
    },
    /// Wave-1 step 4 (`?cmdInterp=on` ONLY) — one raw input-action edge
    /// for the retail interpreter lane (ADJ-4: JS forwards INPUT-ACTION
    /// ids 0x29-0x32, resolved to motion commands wasm-side by
    /// `on_action`; the P14 keymap bugs are fixed by construction).
    /// `down` = press vs release. The legacy `ManualSet` lane never
    /// carries keyboard edges while the flag is on (ownership row 4).
    KeyEdge { action: u32, down: bool },
    /// Retail `CommandInterpreter::MaybeStopCompletely` (acclient.c:717557),
    /// which `ClientMagicSystem::FreeHandsAndCastSpell` (:403775), the
    /// untargeted `CastSpell` arm and `ClientCombatSystem::StartAttackRequest`
    /// (:408917) all call BEFORE sending the request: clear every held
    /// command, drop autorun, stop the body, send the movement event. A
    /// held key does not count again until it is re-pressed — which is why
    /// retail slidecasting needs re-tapping (PARITY-LEDGER H2 / R1).
    /// Interpreter lane only; ingested beside KeyEdge (needs world access).
    MaybeStopCompletely,
    /// streaming-teleport-2 (2026-10-08 follow-ups, `?teleportHook`) — the
    /// LOCAL player's teleport landed: retail
    /// `SmartBox::PlayerPositionUpdated(teleporting=1)` (acclient.c:
    /// 144695-144712, from `TeleportPlayer` :144733 when the destination
    /// UpdatePosition carries a newer teleport stamp, :145196-145198) runs
    /// `CPhysicsObj::teleport_hook` (:322237: CancelMoveTo(0x3C ITeleported),
    /// UnStick, …) and then `CommandInterpreter::PlayerTeleported` (:716924:
    /// SetAutoRun(0,1) + SendMovementEvent). Both lanes; ingested beside
    /// KeyEdge (needs world access). See
    /// [`MovementSystem::apply_player_teleported`].
    PlayerTeleported,
    Autonomous(AutonomousDriveIntent),
    Transient(TransientMotionIntent),
    ArriveAtPose {
        pose: holtburger_common::position::WorldPosition,
    },
    SnapFacing {
        heading: f32,
    },
    Stop,
    /// A14-I2 mirror of [`PlayerDriveIntent::PursueObject`].
    Pursue {
        target: Guid,
        object_radius: f32,
        object_height: f32,
        run: bool,
    },
    /// A14-I2 mirror of [`PlayerDriveIntent::TurnToObject`].
    PursuitTurnToObject { target: Guid },
    /// A14-I2 mirror of [`PlayerDriveIntent::TurnToHeading`]
    /// (`heading` still RADIANS here; degrees conversion at apply).
    PursuitTurnToHeading { heading: f32 },
    /// A14-I2 mirror of [`PlayerDriveIntent::CancelPursuit`].
    CancelPursuit,
    /// rynth Phase-1 mirror of [`PlayerDriveIntent::MoveToPosition`].
    MoveToPosition {
        cell_id: Guid,
        position: holtburger_common::math::Vector3,
        run: bool,
    },
}

/// ORACLE (`?moveTelemetry=1`) — the movement system's own per-tick view,
/// serialized into the parity oracle's JSONL alongside the pose/velocity the
/// wasm arm reads off the world.
///
/// Every field is an `Option` because the interpreter and the local motion
/// interp are both absent before world entry, and a telemetry dump that
/// invents zeros for "not attached yet" would read as a real measurement in
/// the differ. `None` serializes to JSON `null`, which the differ skips.
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct MovementTelemetry {
    /// The interpreter's RAW hold-run latch — the SHIFT key state, NOT the
    /// gait. Under the run-by-default option ([`UI_TOGGLES_RUN`]) `false`
    /// means RUN. Read [`Self::effective_gait`] for the gait; reading this
    /// field as a gait is the exact inversion the first parity run made
    /// (2026-08-11: `gait: "walk"` reported for a genuine run).
    pub hold_run: Option<bool>,
    /// ORACLE session 2 — the DERIVED base gait, `"run"` | `"walk"`, from the
    /// one `hold_run XOR UITogglesRun` law
    /// ([`MovementSystem::gait_from_hold_run`], retail
    /// `CommandInterpreter::SetHoldRun` acclient.c:716990-716991). This is
    /// the field a parity driver must assert against a scenario's
    /// `gait_expected`.
    pub effective_gait: Option<&'static str>,
    /// ORACLE session 2 — the LOCAL composed drive (`active_drive`), which is
    /// where the local player's manual movement actually lives. The
    /// `movement_managers` motion-interp fields below are populated from the
    /// WIRE lane and stay `None` for the local player by construction, so
    /// before these fields existed a local-player dump looked empty.
    /// `"manual"` | `"autonomous"`, or `None` when no drive is installed.
    pub drive_kind: Option<&'static str>,
    /// Manual drive only: the gait actually installed on the drive.
    pub drive_gait: Option<&'static str>,
    /// Manual drive only: `"forward"` | `"backstep"`.
    pub drive_forward: Option<&'static str>,
    /// Manual drive only: `"left"` | `"right"` (strafe axis).
    pub drive_sidestep: Option<&'static str>,
    /// Manual drive only: `"left"` | `"right"` (turn axis).
    pub drive_turning: Option<&'static str>,
    pub auto_run: Option<bool>,
    pub run_rate: Option<f32>,
    pub speed_factor: Option<f32>,
    pub current_style: Option<u32>,
    /// "walk" | "run" | "substate:0x…" — the interpreted forward slot.
    pub forward_command: Option<String>,
    /// Signed: negative is backstep.
    pub forward_speed: Option<f32>,
    /// Signed: negative is left.
    pub sidestep_speed: Option<f32>,
    pub turn_speed: Option<f32>,
    pub raw_current_holdkey: Option<String>,
    pub raw_forward_speed: Option<f32>,
    pub raw_forward_holdkey: Option<String>,
    pub pending_motions: usize,
    pub cast_window_active: bool,
    pub last_move_was_autonomous: bool,
    pub tick_count: u32,
}

/// Wave-1 step 5 (PLAN rows 12-13) — the `?cmdInterp=on` lane's
/// JS-facing event stream: what the renderer must react to now that the
/// legacy sig-diff side-effects (W3.1 forward clip, anim-break cut,
/// `setSidestepLayer`) are silenced under the flag. Drained per tick by
/// the wasm TickMovement arm and forwarded as `ClientEvent` kind 61
/// (+ the existing kind-56 jump-refusal toast).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CmdInterpEvent {
    /// Row 12 — a fresh forward-intent edge evicted the forward slot
    /// (retail `HandleNewForwardMovement`): cut the local cast gesture.
    ForwardSlotEvicted,
    /// FU-A control reclaim actually flipped control (ADJ-15 Q3
    /// instrumentation for the 1070 A/B).
    ControlReclaimed {
        /// True = the use_time pump's post-anim auto-reclaim; false = an
        /// edge-driven TakeControl. Diag-only distinction (kind-61 p2).
        via_use_time: bool,
    },
    /// Rows 12-13 — the composed drive a dispatched edge/pump installed:
    /// JS drives the forward base clip + the sidestep overlay from it.
    /// Axes are -1/0/+1 (`forward`: backstep/idle/forward, `side`:
    /// left/idle/right, `turn`: left/idle/right).
    DriveApplied {
        forward: i8,
        side: i8,
        turn: i8,
        run: bool,
    },
    /// Row-8 tail — a jump refusal (retail code) for the kind-56 toast.
    JumpRefused(u32),
}

/// A14-I2 (W3+ S10) — a pursuit entry queued at ingest (no world
/// access) and applied through the `MovementManager` facade in `tick`
/// (`MoveToManager::PerformMovement` analog, acclient.c:346123-346145).
#[derive(Debug, Clone, Copy, PartialEq)]
enum PendingPursuitCommand {
    Pursue {
        target: Guid,
        object_radius: f32,
        object_height: f32,
        run: bool,
    },
    TurnToObject {
        target: Guid,
    },
    TurnToHeading {
        heading_rad: f32,
    },
    /// `restore_manual`: a JS `CancelPursuit` restores the held manual
    /// drive (the stomp fix applies to aborts too); an explicit `Stop`
    /// does not (the player asked for an all-stop).
    Cancel {
        restore_manual: bool,
    },
    /// streaming-teleport-2 — `CPhysicsObj::teleport_hook`'s
    /// `MovementManager::CancelMoveTo(0x3C ITeleported)`
    /// (acclient.c:322237-322248): cancels ANY local MoveTo (an S10 pursuit
    /// or a server-commanded one), with no manual restore — the same arm as
    /// `Cancel { restore_manual: false }`, latching 0x3C instead of 0x36.
    Teleported,
    /// rynth Phase-1 — retail `MoveToPosition` type 7. The origin is the
    /// command's own pose (no target lookup, no zero-fallback risk).
    MoveToPosition {
        cell_id: Guid,
        position: holtburger_common::math::Vector3,
        run: bool,
    },
    /// F2 ([`USE_SERVER_MOVETO_DRIVER`]) — a SERVER-commanded MoveTo
    /// (wire types 6/7) for the local player. Distinct from the S10
    /// entries above because those synthesize `MovementParameters`
    /// from a `run` bool, while the wire carries the real block
    /// (`MovementParameters::UnPackNet`, unpack cases 6/7) — the
    /// `Sticky (0x80)` bit that arms the arrival handoff, the ACE
    /// melee-charge `fail_distance` 15.0 / `speed` 1.5 /
    /// `walk_run_threshhold`, and `distance_to_object`.
    ServerMoveTo {
        /// `Some` = type 6 (`MoveToObject`) with a resolved target;
        /// `None` = type 7 (`MoveToPosition`).
        target: Option<Guid>,
        /// Wire `Origin`, split so this entry stays `Copy` (the
        /// protocol `Origin` is not).
        cell_id: Guid,
        position: holtburger_common::math::Vector3,
        object_radius: f32,
        object_height: f32,
        params: MovementParameters,
        drive: ServerMoveToDrive,
    },
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum ActiveDriveIntent {
    Manual(MotionState),
    Autonomous(AutonomousDriveIntent),
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct ActiveDriveState {
    intent: ActiveDriveIntent,
    until: Option<Instant>,
}

impl ActiveDriveState {
    fn manual(state: MotionState, until: Option<Instant>) -> Self {
        Self {
            intent: ActiveDriveIntent::Manual(state),
            until,
        }
    }

    fn autonomous(intent: AutonomousDriveIntent) -> Self {
        Self {
            intent: ActiveDriveIntent::Autonomous(intent),
            until: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct ServerMotionIntent {
    state: MotionState,
    motion_style: MotionStyle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TransientMotionIntent {
    command: InterpretedMotionCommand,
    motion_style: MotionStyle,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct ServerControlledProjection {
    pub target_pose: holtburger_common::position::WorldPosition,
    pub speed_mps: f32,
    /// F1 (COL-21) — retail's own `get_command` hold-key outcome for
    /// this approach (acclient.c:346213-346221), resolved once at
    /// install. The drive used to re-derive the gait from
    /// `speed_mps > 1.0`, which cannot separate a real walk
    /// (`WALK_ANIM_SPEED` 3.12 m/s) from a real run.
    pub gait: crate::client::movement_types::Gait,
}

fn server_motion_intent(state: MotionState, motion_style: MotionStyle) -> ServerMotionIntent {
    ServerMotionIntent {
        state,
        motion_style,
    }
}

/// The exact inverse of [`holtburger_common::Vector3::heading_to`] — given
/// an AC heading in radians (0 = West, 90 = North, 180 = East, 270 = South,
/// matching that method's own doc comment), returns the planar (z=0) unit
/// vector that would produce it. Used ONLY by
/// [`MovementSystem::drive_local_moveto`]'s stall-recovery arm to turn a
/// perturbed heading back into a steering direction — recovers `direction`
/// from `heading` the same way `Vector3::zero().heading_to(&planar)`
/// recovers `heading` from `direction`, so
/// `direction_for_heading_rad(v.heading_to(&target)) ≈ target.normalize()`
/// round-trips (pinned by the unit test below).
fn direction_for_heading_rad(heading_rad: f32) -> Vector3 {
    let heading_deg = heading_rad.to_degrees();
    let math_deg = (450.0 - heading_deg).rem_euclid(360.0);
    let math_rad = math_deg.to_radians();
    Vector3::new(-math_rad.sin(), math_rad.cos(), 0.0)
}

/// SLOW-RUN — the planar (x, y) length of a velocity or offset.
fn planar_speed(v: Vector3) -> f32 {
    (v.x * v.x + v.y * v.y).sqrt()
}

/// SLOW-RUN — a drive's axes as −1/0/+1 (forward, side, turn) plus the run
/// gait, for the detector's context snapshot.
fn slow_run_axes(state: MotionState) -> (i8, i8, i8, bool) {
    (
        match state.forward {
            Some(ForwardLocomotion::Forward) => 1,
            Some(ForwardLocomotion::Backstep) => -1,
            None => 0,
        },
        match state.sidestep {
            Some(SidestepLocomotion::StrafeRight) => 1,
            Some(SidestepLocomotion::StrafeLeft) => -1,
            None => 0,
        },
        match state.turning {
            Some(Turn::Right) => 1,
            Some(Turn::Left) => -1,
            None => 0,
        },
        state.gait == crate::client::movement_types::Gait::Run,
    )
}

impl MovementSystem {
    pub(crate) fn new() -> Self {
        Self {
            sequence_diagnostics: MovementSequenceDiagnostics::default(),
            queued_drive_commands: Vec::new(),
            pending_transient_motion: None,
            pending_arrival_pose: None,
            pending_snap_facing: None,
            active_drive: None,
            server_motion_active: false,
            last_server_motion_intent: None,
            suppress_frontend_autonomous_once: false,
            server_controlled_projection: None,
            server_controlled_projection_installed_at: None,
            cell_null_since: None,
            next_autonomous_position_heartbeat_at: None,
            last_sent_autonomous_pose: None,
            last_sent_autonomous_contact: None,
            last_sent_contact_plane: None,
            last_acked_force_position_sequence: None,
            heartbeats_sent: 0,
            motion_table_manager: MotionTableManager::new(),
            local_motion_interp: MotionInterp::default(),
            movement_managers: HashMap::new(),
            unified_transition_runtime: false,
            faithful_transition_runtime: false,
            faithful_entity_collision_runtime: false,
            fu3_diag_runtime: false,
            fu3_diag_tick: std::cell::Cell::new(0),
            ground_keep_logs: std::cell::Cell::new(0),
            ground_loss_logs: std::cell::Cell::new(0),
            jump_pack_logs: std::cell::Cell::new(0),
            slow_run: crate::slow_run_diag::SlowRunMonitor::new(),
            last_autonomous_position_sent_at: None,
            last_move_to_state_sent_at: None,
            last_self_position_echo_at: None,
            last_server_motion_at: None,
            last_server_motion_rate: f32::NAN,
            faithful_outdoor_runtime: None,
            local_moveto_motion_runtime: None,
            retail_moveto_cancel_runtime: None,
            local_voyeur: None,
            faithful_stepup_runtime: None,
            outdoor_static_grounding_runtime: None,
            building_overlap_runtime: None,
            retail_ground_runtime: None,
            terrain_plane_frame_runtime: None,
            airborne_check_contact_runtime: None,
            walkable_landing_ground_runtime: None,
            setup_player_body_runtime: None,
            jump_launch_cap_runtime: None,
            jump_load_gate_runtime: None,
            retail_position_event_gate_runtime: None,
            ap_contact_plane_resend_runtime: None,
            ap_travel_resend_runtime: None,
            dead_input_gate_runtime: None,
            server_moveto_driver_runtime: None,
            sticky_idle_step_runtime: None,
            sticky_idle_transition_runtime: None,
            landing_bounce_runtime: None,
            bounce_along_slope_runtime: None,
            clamp_along_ground_runtime: None,
            clamp_replant_runtime: None,
            server_moveto_drive: None,
            cast_move_runtime: None,
            cast_hold_reclaim_runtime: None,
            cast_lock_revive_runtime: None,
            local_cast_window_active: false,
            cast_requests_pending: 0,
            cast_requests_since: None,
            cast_lock_deferred_keys: Vec::new(),
            cast_move_lock_runtime: None,
            slide_cast_runtime: None,
            cmd_interp_runtime: None,
            command_interpreter: None,
            pending_cmd_interp_sends: Vec::new(),
            was_exhausted: false,
            pending_post_stop_actions: Vec::new(),
            motion_state_pulses_sent: 0,
            pending_cmd_interp_jump_release: false,
            cmd_interp_events: Vec::new(),
            local_rig_autonomous_motion: None,
            retail_quantum_runtime: None,
            last_move_was_autonomous: false,
            pending_take_control: false,
            jump_charge: JumpChargeClock::new(),
            sticky_timeout_pending: std::cell::Cell::new(false),
            manual_moveto_cancel_pending: false,
            last_manual_drive: None,
            pending_pursuit_commands: Vec::new(),
            local_pursuit_engaged: false,
            moveto_stall: MoveToStallRecovery::default(),
            auto_run: false,
            teleport_hook_armed: false,
        }
    }

    /// A6-T1/T2 — install the `?unifiedTransition=on` runtime carrier
    /// (see [`USE_UNIFIED_TRANSITION`]).
    pub(crate) fn set_unified_transition(&mut self, on: bool) {
        self.unified_transition_runtime = on;
    }

    /// Phase 3 B4 — install the Phase-B `?faithfulTransition=on` runtime carrier
    /// (see [`USE_FAITHFUL_TRANSITION`]). Phase B wired the handle/URL-flag
    /// plumbing (`MovementSystemHandle::set_faithful_transition` ←
    /// `parse_faithful_transition_flag`); this is the runtime entry it targets.
    pub(crate) fn set_faithful_transition(&mut self, on: bool) {
        self.faithful_transition_runtime = on;
    }

    /// FU-3 (2026-07-20) — install the faithful-driver entity-collision runtime
    /// carrier (see [`USE_FAITHFUL_ENTITY_COLLISION`]). Default-off; test A/B
    /// and any future URL-flag plumbing target this entry.
    pub(crate) fn set_faithful_entity_collision(&mut self, on: bool) {
        self.faithful_entity_collision_runtime = on;
    }

    /// COL-DIAG (2026-08-04) — install the `?fu3Diag=on` runtime carrier.
    /// Diagnostic only; does not change any collision decision.
    pub(crate) fn set_fu3_diag(&mut self, on: bool) {
        self.fu3_diag_runtime = on;
    }

    /// Phase 3 Phase D (2026-06-28) — install the `?faithfulOutdoor=off` runtime
    /// carrier (see [`USE_FAITHFUL_OUTDOOR`]). The wasm recv-loop init calls this
    /// once with the parsed flag (default-ON; `=off` forces the outdoor
    /// heightfield fallback). Read by the OUTDOOR branch of the faithful bridge
    /// via the `faithful_outdoor` dispatch arg threaded from
    /// [`Self::faithful_outdoor_enabled`].
    pub(crate) fn set_faithful_outdoor(&mut self, on: bool) {
        self.faithful_outdoor_runtime = Some(on);
    }

    /// MoveTo refactor phase D — install `?localMoveToMotion` (see
    /// [`USE_LOCAL_MOVETO_MOTION`]).
    pub(crate) fn set_local_moveto_motion(&mut self, on: bool) {
        self.local_moveto_motion_runtime = Some(on);
    }

    /// [`USE_LOCAL_MOVETO_MOTION`] effective predicate.
    pub(crate) fn local_moveto_motion_enabled(&self) -> bool {
        self.local_moveto_motion_runtime
            .unwrap_or(USE_LOCAL_MOVETO_MOTION)
    }

    /// Cast-movement fix 2 — install `?retailMoveToCancel` (see
    /// [`USE_RETAIL_MOVETO_CANCEL`]).
    pub(crate) fn set_retail_moveto_cancel(&mut self, on: bool) {
        self.retail_moveto_cancel_runtime = Some(on);
    }

    /// [`USE_RETAIL_MOVETO_CANCEL`] effective predicate.
    pub(crate) fn retail_moveto_cancel_enabled(&self) -> bool {
        self.retail_moveto_cancel_runtime
            .unwrap_or(USE_RETAIL_MOVETO_CANCEL)
    }

    /// Phase 3 Phase E1 / WS-D (2026-06-29) — install the `?stepUp=off` runtime
    /// carrier (see [`USE_FAITHFUL_STEPUP`]). The wasm recv-loop init calls this
    /// once with the parsed flag (default-ON; `=off` forces the pre-E1
    /// stop-at-base behavior). Read by the WS-B/WS-C climb seams via the
    /// `faithful_stepup` dispatch arg threaded from
    /// [`Self::faithful_stepup_enabled`].
    pub(crate) fn set_faithful_stepup(&mut self, on: bool) {
        self.faithful_stepup_runtime = Some(on);
    }

    /// (2026-06-30) — install the `?roofGrounding=off` runtime carrier (see
    /// [`USE_OUTDOOR_STATIC_GROUNDING`]). The wasm recv-loop init calls this once
    /// with the parsed flag (default-ON; `=off` forces the pre-2026-06-30
    /// indoor-only `ON_WALKABLE` latch). Baked into
    /// `TransitionGates::outdoor_static_grounding` at the dispatch site.
    pub(crate) fn set_outdoor_static_grounding(&mut self, on: bool) {
        self.outdoor_static_grounding_runtime = Some(on);
    }

    /// Phase 3 Phase D (2026-06-28, Option C) — install the
    /// `?buildingOverlap=off` runtime carrier (see [`USE_BUILDING_OVERLAP`]). The
    /// wasm recv-loop init calls this once with the parsed flag (default-ON;
    /// `=off` reproduces the retail home-cell-only walk-through for the A/B
    /// proof). Read at bake time via [`Self::building_overlap_enabled`].
    pub(crate) fn set_building_overlap(&mut self, on: bool) {
        self.building_overlap_runtime = Some(on);
    }

    /// (2026-07-02) — install the `?retailGround=off` runtime carrier (see
    /// [`USE_RETAIL_GROUND`]). The wasm recv-loop init calls this once with
    /// the parsed flag (default-ON; `=off` rolls the retail outdoor
    /// ground-movement port back). Baked into
    /// `TransitionGates::retail_ground` at the dispatch sites.
    pub(crate) fn set_retail_ground(&mut self, on: bool) {
        self.retail_ground_runtime = Some(on);
    }

    /// TIER-3 (2026-07-28) — install the `?terrainPlaneFrame=off` runtime
    /// carrier (see [`USE_WORLD_FRAME_TERRAIN_PLANE`]).
    pub(crate) fn set_terrain_plane_frame(&mut self, on: bool) {
        self.terrain_plane_frame_runtime = Some(on);
    }

    /// TIER-3 (2026-07-28) — install the `?airborneContact=off` runtime
    /// carrier (see [`USE_AIRBORNE_CHECK_CONTACT`]).
    pub(crate) fn set_airborne_check_contact(&mut self, on: bool) {
        self.airborne_check_contact_runtime = Some(on);
    }

    /// TIER-3 (2026-07-28) — install the `?walkableGround=off` runtime
    /// carrier (see [`USE_WALKABLE_LANDING_GROUND`]).
    pub(crate) fn set_walkable_landing_ground(&mut self, on: bool) {
        self.walkable_landing_ground_runtime = Some(on);
    }

    /// physics-collision-2 (2026-10-13) — install the `?setupPlayerBody=off`
    /// runtime carrier (see [`USE_SETUP_PLAYER_BODY`]).
    pub(crate) fn set_setup_player_body(&mut self, on: bool) {
        self.setup_player_body_runtime = Some(on);
    }

    /// R1 motioninterp-1 (2026-10-08) — install the `?jumpLaunchCap=off`
    /// runtime carrier (see [`USE_JUMP_LAUNCH_CAP`]).
    pub(crate) fn set_jump_launch_cap(&mut self, on: bool) {
        self.jump_launch_cap_runtime = Some(on);
    }

    /// [`USE_JUMP_LAUNCH_CAP`] effective predicate.
    pub(crate) fn jump_launch_cap_enabled(&self) -> bool {
        self.jump_launch_cap_runtime.unwrap_or(USE_JUMP_LAUNCH_CAP)
    }

    /// R1 motioninterp-2 (2026-10-08) — install the `?jumpLoadGate=off`
    /// runtime carrier (see [`USE_JUMP_LOAD_GATE`]).
    pub(crate) fn set_jump_load_gate(&mut self, on: bool) {
        self.jump_load_gate_runtime = Some(on);
    }

    /// [`USE_JUMP_LOAD_GATE`] effective predicate.
    pub(crate) fn jump_load_gate_enabled(&self) -> bool {
        self.jump_load_gate_runtime.unwrap_or(USE_JUMP_LOAD_GATE)
    }

    /// R1 outbound-1/2/3 (2026-10-08) — install the `?apRetailGate=off`
    /// runtime carrier (see [`USE_RETAIL_POSITION_EVENT_GATE`]).
    pub(crate) fn set_retail_position_event_gate(&mut self, on: bool) {
        self.retail_position_event_gate_runtime = Some(on);
    }

    /// [`USE_RETAIL_POSITION_EVENT_GATE`] effective predicate.
    pub(crate) fn retail_position_event_gate_enabled(&self) -> bool {
        self.retail_position_event_gate_runtime
            .unwrap_or(USE_RETAIL_POSITION_EVENT_GATE)
    }

    /// death-1 (R2 2026-10-08) — install the `?deadInputGate=off` runtime
    /// carrier (see [`USE_DEAD_INPUT_GATE`]).
    pub(crate) fn set_dead_input_gate(&mut self, on: bool) {
        self.dead_input_gate_runtime = Some(on);
    }

    /// [`USE_DEAD_INPUT_GATE`] effective predicate.
    pub(crate) fn dead_input_gate_enabled(&self) -> bool {
        self.dead_input_gate_runtime.unwrap_or(USE_DEAD_INPUT_GATE)
    }

    /// death-1 — retail `PlayerIsDead` as this lane sees it: the gate is on
    /// AND the server's interpreted forward command is Dead
    /// (`PlayerState::server_forward_dead`).
    pub(crate) fn local_player_dead_gated(&self, world: &WorldState) -> bool {
        self.dead_input_gate_enabled() && world.player.server_forward_dead
    }

    /// Test seam for [`USE_AP_CONTACT_PLANE_RESEND`] (default off).
    #[cfg(test)]
    pub(crate) fn set_ap_contact_plane_resend_for_test(&mut self, on: bool) {
        self.ap_contact_plane_resend_runtime = Some(on);
    }

    /// SLOW-RUN (2026-10-11) — install the `?apPlaneResend` runtime carrier
    /// (browser DEFAULT ON, `=off` escape; see [`USE_AP_CONTACT_PLANE_RESEND`]).
    pub(crate) fn set_ap_contact_plane_resend(&mut self, on: bool) {
        self.ap_contact_plane_resend_runtime = Some(on);
    }

    /// [`USE_AP_CONTACT_PLANE_RESEND`] effective predicate. Only meaningful
    /// under [`Self::retail_position_event_gate_enabled`].
    fn ap_contact_plane_resend_enabled(&self) -> bool {
        self.ap_contact_plane_resend_runtime
            .unwrap_or(USE_AP_CONTACT_PLANE_RESEND)
    }

    /// SLOW-RUN 2 (2026-10-21) — install the `?apTravelResend` runtime carrier
    /// (browser DEFAULT ON, `=off` escape; see [`USE_AP_TRAVEL_RESEND`]).
    pub(crate) fn set_ap_travel_resend(&mut self, on: bool) {
        self.ap_travel_resend_runtime = Some(on);
    }

    /// [`USE_AP_TRAVEL_RESEND`] effective predicate. Only meaningful under
    /// [`Self::retail_position_event_gate_enabled`].
    fn ap_travel_resend_enabled(&self) -> bool {
        self.ap_travel_resend_runtime.unwrap_or(USE_AP_TRAVEL_RESEND)
    }

    /// F2 (2026-07-27) — install the `?serverMoveToDriver=off` runtime
    /// carrier (see [`USE_SERVER_MOVETO_DRIVER`]). The wasm recv-loop
    /// init calls this once with the parsed flag (default-ON; `=off`
    /// returns server MoveTo 6/7 to the `ServerControlledProjection`
    /// lane).
    pub(crate) fn set_server_moveto_driver(&mut self, on: bool) {
        self.server_moveto_driver_runtime = Some(on);
    }

    /// [`USE_SERVER_MOVETO_DRIVER`] effective predicate. ANDed with
    /// [`USE_MOVETO_DRIVER`] because nothing steers a directive the
    /// driver shim is not running (the S10 compose rule).
    pub(crate) fn server_moveto_driver_enabled(&self) -> bool {
        USE_MOVETO_DRIVER
            && self
                .server_moveto_driver_runtime
                .unwrap_or(USE_SERVER_MOVETO_DRIVER)
    }

    /// F2 follow-on (2026-07-27) — install the `?stickyIdleStep=off`
    /// runtime carrier (see [`USE_STICKY_IDLE_STEP`]).
    pub(crate) fn set_sticky_idle_step(&mut self, on: bool) {
        self.sticky_idle_step_runtime = Some(on);
    }

    /// [`USE_STICKY_IDLE_STEP`] effective predicate.
    pub(crate) fn sticky_idle_step_enabled(&self) -> bool {
        self.sticky_idle_step_runtime.unwrap_or(USE_STICKY_IDLE_STEP)
    }

    /// STICKY-TRANSITION (2026-10-11) — install the
    /// `?stickyIdleTransition=off` runtime carrier (see
    /// [`USE_STICKY_IDLE_TRANSITION`]).
    pub(crate) fn set_sticky_idle_transition(&mut self, on: bool) {
        self.sticky_idle_transition_runtime = Some(on);
    }

    /// [`USE_STICKY_IDLE_TRANSITION`] effective predicate.
    pub(crate) fn sticky_idle_transition_enabled(&self) -> bool {
        self.sticky_idle_transition_runtime
            .unwrap_or(USE_STICKY_IDLE_TRANSITION)
    }

    /// LANDING-BOUNCE (2026-10-11) — install the `?landingBounce` runtime
    /// carrier (see [`USE_LANDING_BOUNCE`]; the browser passes ON unless
    /// `=off`).
    pub(crate) fn set_landing_bounce(&mut self, on: bool) {
        self.landing_bounce_runtime = Some(on);
    }

    /// [`USE_LANDING_BOUNCE`] effective predicate.
    pub(crate) fn landing_bounce_enabled(&self) -> bool {
        self.landing_bounce_runtime.unwrap_or(USE_LANDING_BOUNCE)
    }

    /// BOUNCE-ALONG-SLOPE (2026-10-11) — install the `?bounceAlongSlope`
    /// runtime carrier (see [`USE_BOUNCE_ALONG_SLOPE`]; the browser passes ON
    /// unless `=off`).
    pub(crate) fn set_bounce_along_slope(&mut self, on: bool) {
        self.bounce_along_slope_runtime = Some(on);
    }

    /// [`USE_BOUNCE_ALONG_SLOPE`] effective predicate (meaningful only while
    /// [`Self::landing_bounce_enabled`]).
    pub(crate) fn bounce_along_slope_enabled(&self) -> bool {
        self.bounce_along_slope_runtime
            .unwrap_or(USE_BOUNCE_ALONG_SLOPE)
    }

    /// CLAMP-ALONG-GROUND (2026-10-11) — install the `?clampAlongGround`
    /// runtime carrier (see [`USE_CLAMP_ALONG_GROUND`]; the browser passes ON
    /// unless `=off`).
    pub(crate) fn set_clamp_along_ground(&mut self, on: bool) {
        self.clamp_along_ground_runtime = Some(on);
    }

    /// [`USE_CLAMP_ALONG_GROUND`] effective predicate.
    pub(crate) fn clamp_along_ground_enabled(&self) -> bool {
        self.clamp_along_ground_runtime.unwrap_or(USE_CLAMP_ALONG_GROUND)
    }

    /// CLAMP-REPLANT (2026-10-18) — install the `?clampReplant` runtime
    /// carrier (see [`USE_CLAMP_REPLANT`]; the browser passes ON unless
    /// `=off`).
    pub(crate) fn set_clamp_replant(&mut self, on: bool) {
        self.clamp_replant_runtime = Some(on);
    }

    /// [`USE_CLAMP_REPLANT`] effective predicate.
    pub(crate) fn clamp_replant_enabled(&self) -> bool {
        self.clamp_replant_runtime.unwrap_or(USE_CLAMP_REPLANT)
    }

    /// CLAMP-REPLANT — the grounded slice the post-transition clamps moved,
    /// placed by the transition at the clamped XY (see [`USE_CLAMP_REPLANT`]
    /// and the call site in `finish_manual_slice_via_transition`). `None`
    /// keeps the `?clampAlongGround` plane carry: the re-run collided, came
    /// back ungrounded, or carried the body past the clamped offset.
    fn replant_after_clamp(
        &self,
        world: &WorldState,
        input: &holtburger_world::spatial::transition::TransitionInput,
        outcome: &holtburger_world::spatial::transition::TransitionOutcome,
        clamped: &holtburger_common::position::WorldPosition,
        leash_delta: Vector3,
    ) -> Option<holtburger_world::spatial::transition::TransitionOutcome> {
        use holtburger_world::spatial::collision::TransitionState;
        use holtburger_world::spatial::transition::{TransitionInput, TransitionOutcome};
        let begin_g = input.begin.global_coords();
        let clamped_g = clamped.global_coords();
        let (cx, cy) = (clamped_g.x - begin_g.x, clamped_g.y - begin_g.y);
        let clamped_len = cx.hypot(cy);
        if clamped_len < CLAMP_REPLANT_HELD_M {
            // Held where it began: planted where it stood, on the plane it
            // stood on.
            return Some(TransitionOutcome {
                pose: holtburger_common::position::WorldPosition {
                    rotation: clamped.rotation,
                    ..input.begin
                },
                contact_plane: input.last_contact_plane.or(outcome.contact_plane),
                cell_changed: false,
                ..*outcome
            });
        }
        let retry_input = TransitionInput {
            end: holtburger_common::position::WorldPosition {
                landblock_id: input.begin.landblock_id,
                coords: Vector3::new(
                    input.begin.coords.x + cx,
                    input.begin.coords.y + cy,
                    input.begin.coords.z + leash_delta.z,
                ),
                rotation: input.end.rotation,
            },
            ..*input
        };
        let retry = holtburger_world::spatial::transition::find_transitional_position_dispatch(
            world,
            &retry_input,
            self.faithful_transition_enabled(),
            self.faithful_outdoor_enabled(),
            self.faithful_stepup_enabled(),
        );
        let ok = !matches!(
            retry.state,
            TransitionState::Collided | TransitionState::Invalid
        );
        let landed = retry.pose.global_coords();
        let moved_len = (landed.x - begin_g.x).hypot(landed.y - begin_g.y);
        (ok && retry.grounded && moved_len <= clamped_len + CLAMP_REPLANT_SLACK_M).then_some(retry)
    }

    /// (2026-07-02) — install the `?castMove=off` runtime carrier (see
    /// [`USE_CAST_MOVE`]).
    pub(crate) fn set_cast_move(&mut self, on: bool) {
        self.cast_move_runtime = Some(on);
    }

    /// Physics-parity 2026-07-03 — install the `?retailQuantum=on`
    /// runtime carrier (see [`USE_RETAIL_QUANTUM`]; default OFF pending
    /// the DECISIONS-A1-O5 reopen + move_to turn regression at 0.2 s).
    pub(crate) fn set_retail_quantum(&mut self, on: bool) {
        self.retail_quantum_runtime = Some(on);
    }

    /// [`USE_RETAIL_GROUND`] effective predicate (const default overridden
    /// by the `?retailGround=off` runtime carrier).
    pub(crate) fn retail_ground_enabled(&self) -> bool {
        self.retail_ground_runtime.unwrap_or(USE_RETAIL_GROUND)
    }

    /// [`USE_WORLD_FRAME_TERRAIN_PLANE`] effective predicate
    /// (`?terrainPlaneFrame=off` runtime carrier over the const default).
    pub(crate) fn terrain_plane_frame_enabled(&self) -> bool {
        self.terrain_plane_frame_runtime
            .unwrap_or(USE_WORLD_FRAME_TERRAIN_PLANE)
    }

    /// [`USE_AIRBORNE_CHECK_CONTACT`] effective predicate
    /// (`?airborneContact=off` runtime carrier over the const default).
    pub(crate) fn airborne_check_contact_enabled(&self) -> bool {
        self.airborne_check_contact_runtime
            .unwrap_or(USE_AIRBORNE_CHECK_CONTACT)
    }

    /// [`USE_WALKABLE_LANDING_GROUND`] effective predicate
    /// (`?walkableGround=off` runtime carrier over the const default).
    pub(crate) fn walkable_landing_ground_enabled(&self) -> bool {
        self.walkable_landing_ground_runtime
            .unwrap_or(USE_WALKABLE_LANDING_GROUND)
    }

    /// [`USE_SETUP_PLAYER_BODY`] effective predicate
    /// (`?setupPlayerBody=off` runtime carrier over the const default).
    pub(crate) fn setup_player_body_enabled(&self) -> bool {
        self.setup_player_body_runtime.unwrap_or(USE_SETUP_PLAYER_BODY)
    }

    /// [`USE_CAST_MOVE`] effective predicate.
    pub(crate) fn cast_move_enabled(&self) -> bool {
        self.cast_move_runtime.unwrap_or(USE_CAST_MOVE)
    }

    /// (2026-07-12, WS04) — install the `?castHoldReclaim=on` runtime
    /// carrier (see [`USE_CAST_HOLD_RECLAIM`]).
    pub(crate) fn set_cast_hold_reclaim(&mut self, on: bool) {
        self.cast_hold_reclaim_runtime = Some(on);
    }

    /// [`USE_CAST_HOLD_RECLAIM`] effective predicate.
    pub(crate) fn cast_hold_reclaim_enabled(&self) -> bool {
        self.cast_hold_reclaim_runtime.unwrap_or(USE_CAST_HOLD_RECLAIM)
    }

    /// SLOW-RUN — install the `?castLockRevive` runtime carrier (see
    /// [`USE_CAST_LOCK_REVIVE`]).
    pub(crate) fn set_cast_lock_revive(&mut self, on: bool) {
        self.cast_lock_revive_runtime = Some(on);
    }

    /// [`USE_CAST_LOCK_REVIVE`] effective predicate.
    pub(crate) fn cast_lock_revive_enabled(&self) -> bool {
        self.cast_lock_revive_runtime.unwrap_or(USE_CAST_LOCK_REVIVE)
    }

    /// WS04 — the JS cast chain stamps its local cast window here (true at
    /// windup start, false at chain completion/fizzle/cancel). Consulted by
    /// the interpreter seam's forward lock while `?castHoldReclaim=on`.
    pub(crate) fn note_local_cast_window(&mut self, active: bool) {
        self.local_cast_window_active = active;
    }

    /// `?castMoveLock=on` runtime carrier install ([`USE_CAST_MOVE_LOCK`]).
    pub(crate) fn set_cast_move_lock(&mut self, on: bool) {
        self.cast_move_lock_runtime = Some(on);
    }

    /// [`USE_CAST_MOVE_LOCK`] effective predicate.
    pub(crate) fn cast_move_lock_enabled(&self) -> bool {
        self.cast_move_lock_runtime.unwrap_or(USE_CAST_MOVE_LOCK)
    }

    /// (2026-10-07) — one of OUR cast requests went out (the recv loop's
    /// CastTargetedSpell / CastUntargetedSpell arms). ACE answers every one
    /// with exactly one UseDone — success after the recoil, or the error
    /// (Player_Magic.cs `SendUseDoneEvent` sites); a cast queued behind a
    /// busy one answers when it eventually runs.
    pub(crate) fn note_cast_request_sent(&mut self, now: Instant) {
        if self.cast_requests_pending == 0 {
            self.cast_requests_since = Some(now);
        }
        self.cast_requests_pending = self.cast_requests_pending.saturating_add(1);
    }

    /// (2026-10-07) — the server's UseDone (0x01C7) landed: retire one
    /// outstanding cast request; the last one releases the cast move lock.
    /// A UseDone for a non-cast action (door, item) with no cast pending is
    /// a no-op.
    pub(crate) fn note_use_done(&mut self) {
        if self.cast_requests_pending == 0 {
            return;
        }
        self.cast_requests_pending -= 1;
        if self.cast_requests_pending == 0 {
            self.release_cast_move_lock();
        }
    }

    /// A cast is in flight (sent, not yet answered).
    pub(crate) fn cast_request_in_flight(&self) -> bool {
        self.cast_requests_pending > 0
    }

    /// [`USE_CAST_MOVE_LOCK`] is holding forward/backward presses right now
    /// — published so the JS local-rig dispatcher does not play a run cycle
    /// for a press the body will not act on until the cast resolves.
    pub(crate) fn cast_move_lock_holding(&self) -> bool {
        self.cast_move_lock_enabled() && self.cast_request_in_flight()
    }

    /// End the cast window: forget the outstanding requests and replay the
    /// held-back presses (still held — their releases were swallowed with
    /// them) as fresh edges, so the player moves off the moment the spell
    /// is out without re-pressing.
    fn release_cast_move_lock(&mut self) {
        self.cast_requests_pending = 0;
        self.cast_requests_since = None;
        for action in std::mem::take(&mut self.cast_lock_deferred_keys) {
            self.queued_drive_commands
                .push(QueuedDriveCommand::KeyEdge { action, down: true });
        }
    }

    /// [`CAST_MOVE_LOCK_MAX`] watchdog — never let a lost UseDone wedge
    /// movement.
    fn expire_cast_move_lock(&mut self, now: Instant) {
        if let Some(since) = self.cast_requests_since
            && now.saturating_duration_since(since) >= CAST_MOVE_LOCK_MAX
        {
            self.release_cast_move_lock();
        }
    }

    /// [`USE_CAST_MOVE_LOCK`] gate for one key edge: `true` = consumed
    /// (held back, or the release of a held-back press).
    fn cast_move_lock_consumes(&mut self, action: u32, down: bool) -> bool {
        if !CAST_MOVE_LOCK_ACTIONS.contains(&action) {
            return false;
        }
        if down {
            if !(self.cast_move_lock_enabled() && self.cast_request_in_flight()) {
                return false;
            }
            if !self.cast_lock_deferred_keys.contains(&action) {
                self.cast_lock_deferred_keys.push(action);
            }
            return true;
        }
        match self.cast_lock_deferred_keys.iter().position(|a| *a == action) {
            Some(i) => {
                self.cast_lock_deferred_keys.remove(i);
                true
            }
            None => false,
        }
    }

    /// `?slideCast=off` runtime carrier install ([`USE_SLIDE_CAST`]).
    pub(crate) fn set_slide_cast(&mut self, on: bool) {
        self.slide_cast_runtime = Some(on);
    }

    /// [`USE_SLIDE_CAST`] effective predicate.
    pub(crate) fn slide_cast_enabled(&self) -> bool {
        self.slide_cast_runtime.unwrap_or(USE_SLIDE_CAST)
    }

    /// [`USE_COMMAND_INTERPRETER`] effective predicate.
    pub(crate) fn cmd_interp_enabled(&self) -> bool {
        self.cmd_interp_runtime.unwrap_or(USE_COMMAND_INTERPRETER)
    }

    /// `?cmdInterp=on/off` runtime carrier install (mirrors
    /// [`Self::set_faithful_outdoor`]'s shape). Wired through
    /// `MovementSystemHandle::set_cmd_interp` from the wasm recv-loop
    /// init.
    pub(crate) fn set_cmd_interp(&mut self, on: bool) {
        self.cmd_interp_runtime = Some(on);
    }

    /// Wave-1 step 4 — queue one raw input-action edge for the
    /// interpreter lane. The wasm `handleKeyAction` export lands here;
    /// JS calls it ONLY under `?cmdInterp=on` (the flag-off legacy lane
    /// stays byte-identical because nothing ever queues a KeyEdge).
    pub(crate) fn enqueue_key_action(&mut self, action: u32, down: bool) {
        if self.cast_move_lock_consumes(action, down) {
            return;
        }
        self.queued_drive_commands
            .push(QueuedDriveCommand::KeyEdge { action, down });
    }

    /// Queue retail `MaybeStopCompletely` (see
    /// [`QueuedDriveCommand::MaybeStopCompletely`]). The cast / attack
    /// request paths call this before their wire send. No-op on the legacy
    /// (`?cmdInterp=off`) lane, which has no command lists to clear.
    pub(crate) fn enqueue_maybe_stop_completely(&mut self) {
        if self.cmd_interp_enabled() {
            self.queued_drive_commands
                .push(QueuedDriveCommand::MaybeStopCompletely);
        }
    }

    /// Queue retail `MaybeStopCompletely` and send `action` right AFTER the
    /// stop's MoveToState flush on the next tick, so ACE sees stop-then-
    /// attack (see `pending_post_stop_actions`). On the legacy
    /// (`?cmdInterp=off`) lane there is no stop, so the action is handed
    /// back for the caller to send immediately.
    pub(crate) fn enqueue_stop_then_action(&mut self, action: GameAction) -> Option<GameAction> {
        if !self.cmd_interp_enabled() {
            return Some(action);
        }
        self.queued_drive_commands
            .push(QueuedDriveCommand::MaybeStopCompletely);
        self.pending_post_stop_actions.push(action);
        None
    }

    /// The ONE outbound ordering rule for actions the recv loop sends
    /// outside the tick. While a combat request is waiting behind its
    /// MaybeStopCompletely (see `pending_post_stop_actions`), any later
    /// action queues BEHIND it instead of overtaking it on the wire — e.g. a
    /// peace-mode toggle pressed in the same frame as an attack must reach
    /// ACE after the attack, as it would in retail. With nothing waiting the
    /// action is handed straight back for an immediate send (the common
    /// case, byte-identical to before).
    pub(crate) fn defer_if_ordered(&mut self, action: GameAction) -> Option<GameAction> {
        if self.pending_post_stop_actions.is_empty() {
            return Some(action);
        }
        self.pending_post_stop_actions.push(action);
        None
    }

    /// Retail wire-latch write — `SmartBox::SetObjectMovement`
    /// (acclient.c:311185-311193) stamps `last_move_was_autonomous` with
    /// the message's autonomous flag on every accepted self motion that
    /// unpacks. Called from the `SelfServerControlledMotion` consumption
    /// site, whose emit gate (handlers/player.rs, accepted &&
    /// !is_autonomous) means this only ever LOWERS the latch for the
    /// local player — exactly retail's shape (autonomous echoes skip
    /// both the latch write and the unpack).
    pub(crate) fn note_server_authored_motion(&mut self, wire_autonomous: bool) {
        self.last_move_was_autonomous = wire_autonomous;
    }

    /// The retail autonomy dispatch predicate —
    /// `CMotionInterp::apply_current_movement` (acclient.c:344305):
    /// `true` = the INTERPRETED (server) state drives the local player
    /// this slice; `false` = raw manual input drives. `?castMove=off`
    /// forces the raw path (the pre-2026-07-02 escape hatch).
    pub(crate) fn interpreted_movement_active(&self) -> bool {
        self.cast_move_enabled() && !self.last_move_was_autonomous
    }

    /// FU5 (row 64) — retail `TakeControlFromServer`
    /// (acclient.c:716934-716953): a fresh local command while the
    /// server holds control returns control to the player —
    /// `controlled_by_server = 0` (the scene's InterpolateTo gate
    /// input, :145215) + `StopInterpolating` (the leash constraint
    /// SURVIVES — disarm is `UnConstrain` only, :389417). The autonomy
    /// latch was already raised by the edge; `StopCompletely`'s
    /// directive-cancel is the existing manual-moveto-cancel machinery.
    fn consume_pending_take_control(&mut self, world: &mut WorldState) {
        if self.pending_take_control {
            self.pending_take_control = false;
            if world.scene.local_server_controlled() {
                world.scene.set_local_server_controlled(false);
                world.stop_local_player_interpolation();
            }
        }
    }

    fn new_command_interpreter(&self) -> super::command_interpreter::CommandInterpreter {
        let mut it = super::command_interpreter::CommandInterpreter::new(0.0);
        // `SetSmartBox(box)` → `player = box->player` (acclient.c:716822-827).
        // The interpreter only ever exists in-world, so both are present.
        it.set_smartbox(true, true);
        // Step 5 (verdict §3.3): the `?castMove`/`?slideCast` URL flags are
        // ALIASES for the interpreter configs — seed them from the runtime
        // carriers once at construction (both parse at boot, before world
        // entry).
        it.honor_autonomy_latch = self.cast_move_enabled();
        it.slidecast_persist = self.slide_cast_enabled();
        it
    }

    /// F3 (batch-D `MOVE-F3-ENABLE`) — the interpreter's WORLD-ENTRY
    /// attach: retail's `SetSmartBox` (acclient.c:716822) → `Enable`
    /// (:716912) pair, run on the first in-world tick of the
    /// `?cmdInterp=on` lane instead of lazily on the first key edge.
    ///
    /// `Enable` reads `hold_run` BEFORE flipping `enabled`, then re-asserts
    /// it through `SetHoldRun` (flat 8) — decomp-exact: `v2 =
    /// this->hold_run; this->enabled = 1; vfptr[2].OnLoseFocus(v2)`. Our
    /// [`super::command_interpreter::CommandInterpreter::enable`] had ZERO
    /// callers, so the lane never ran the re-assert at all. Retail's own
    /// call sites are vtable-dispatched and not recoverable by symbol grep
    /// in the decomp — world entry is holtburger's chosen site, per the
    /// queue card.
    ///
    /// Landing this AFTER MOVE-F2 is load-bearing: pre-F2 the persistent
    /// gait was `active_drive`'s, so an Enable re-assert wrote into a field
    /// the next edge overwrote anyway. Post-F2 `hold_run` IS the gait
    /// truth ([`Self::interp_base_drive`]), so the re-assert establishes it
    /// at world entry.
    ///
    /// The composed drive this produces is DELIBERATELY DISCARDED: attach
    /// is a lifecycle event, not an input edge, and installing an idle
    /// manual drive here would stomp whatever `active_drive` holds (an
    /// autonomous steer, a server MoveTo). Nothing else in the sequence
    /// reaches `self`/`world` — `SetHoldRun` under autonomy only calls
    /// `minterp_set_hold_run`, which writes the seam's local drive
    /// (asserted below).
    fn attach_command_interpreter_at_world_entry(&mut self, now: Instant, world: &mut WorldState) {
        if !self.cmd_interp_enabled() || self.command_interpreter.is_some() {
            return;
        }
        if world.player.guid == Guid::NULL {
            return; // not in world yet — retail attaches at NewPlayer
        }
        let mut interp = self.new_command_interpreter();
        let base = self.interp_base_drive(&interp);
        let mut seams = SystemInterpreterSeams {
            system: self,
            world,
            now,
            drive: base,
            substate: None,
            actions: Vec::new(),
            dispatched: false,
        };
        interp.enable(&mut seams); // :716912
        debug_assert_eq!(
            seams.drive, base,
            "cmdInterp attach: Enable's hold_run re-assert changed the gait at world entry"
        );
        debug_assert!(
            interp.effects.is_empty(),
            "cmdInterp attach: Enable emitted renderer effects at world entry"
        );
        self.command_interpreter = Some(interp);
    }

    /// Wave-1 step 4 — one input-action edge through the retail
    /// interpreter (`?cmdInterp=on` only). The interpreter is moved OUT of
    /// `self` for the call so the seam can borrow the rest of the system +
    /// the world disjointly (the SC-15 borrow split).
    ///
    /// Ownership handover rows implemented here (PLAN table):
    /// - row 1: the seam's `do_motion`/`stop_motion`/`set_latch` are the
    ///   ONLY latch raisers on this lane (retail :317325/:317364/:716946);
    ///   `note_server_authored_motion` stays the wire-side writer.
    /// - row 2: `pending_take_control` is NEVER set here — the ported
    ///   `TakeControlFromServer` runs its full FU-A tail synchronously
    ///   (control return + leash drop through the seam + hold_run
    ///   re-assert + all-three-heads re-apply); asserted below.
    /// - row 3: `last_manual_drive` is re-derived from the interpreter's
    ///   list heads after every edge — the CommandLists ARE held-keys
    ///   truth; the mirror keeps the existing consumers (slideCast
    ///   capture, jump standstill root, autorun restore) on one path.
    /// - row 4: the composed per-axis drive REPLACES `merge_manual_edge`
    ///   (unreachable on this lane — `ManualSet` never carries keyboard
    ///   edges while the flag is on).
    /// - row 9: sends stay with the tick's edge-detector this wave — the
    ///   seam's send methods are deferred no-ops, so the A/B has identical
    ///   send cadence; step 5 flips send ownership onto the interpreter's
    ///   `SendMovementEvent` + the M1 converter.
    fn ingest_interp_op(&mut self, op: InterpOp, now: Instant, world: &mut WorldState) {
        if !self.cmd_interp_enabled() {
            // JS only forwards actions under ?cmdInterp=on; a stray edge
            // here means the gate leaked.
            debug_assert!(false, "interpreter-lane command queued while ?cmdInterp off");
            return;
        }
        // F3: normally already attached at world entry
        // (`attach_command_interpreter_at_world_entry`); the fallback
        // construction stays for the paths that reach an edge without a
        // tick in between (the direct-ingest tests, a flag flipped
        // mid-tick).
        let mut interp = self
            .command_interpreter
            .take()
            .unwrap_or_else(|| self.new_command_interpreter());
        // The wire-side control grabs (MoveTo/TurnTo directives, interp
        // engagement) set the SCENE flag today (they call the legacy
        // lane's machinery, not interp.lose_control_to_server, until the
        // step-5 migration) — mirror it IN so the FU-A/FU-C arms see the
        // real control state at edge time. `?castMove=off`
        // (honor_autonomy_latch false): the mirror never raises the
        // flag, so the FU-C release suppression and the FU-A stomp are
        // inert — raw input always drives (the legacy carrier's
        // `USE_CAST_MOVE=false` semantic).
        let scene_controlled = world.scene.local_server_controlled();
        // death-1: while the server says Dead, retail is ALWAYS
        // server-controlled (the Dead UpdateMotion ran LoseControlToServer,
        // acclient.c:392779-392781, and TakeControlFromServer refuses while
        // dead, :716934) — independent of the castMove alias. Without it a
        // dead press would recurse MovePlayer → LoseKeyboardFocus →
        // ApplyCurrentMovement → MovePlayer (see [`USE_DEAD_INPUT_GATE`]).
        let dead = self.local_player_dead_gated(world);
        interp.controlled_by_server = (interp.honor_autonomy_latch && scene_controlled) || dead;
        if !interp.honor_autonomy_latch && scene_controlled && !dead {
            // The leash still returns to the player on any edge (the
            // legacy lane's latch-raising edge arms all take control
            // too) — just without the retail stomp/revival.
            world.scene.set_local_server_controlled(false);
            world.stop_local_player_interpolation();
        }

        // Base drive: the current effective manual state — unchanged axes
        // carry (retail: an edge dispatches ONE axis; the others keep
        // their last-applied slots), gait from the interpreter's own
        // persistent hold_run (F2 — see `interp_base_drive`).
        // death-1: a dead player's input composes onto NO locomotion — the
        // refused edge must not re-send or re-install axes held at the
        // moment of death (the server's Dead owns the body).
        let base = self.interp_base_drive(&interp);
        let base = if dead {
            MotionState {
                gait: base.gait,
                ..MotionState::default()
            }
        } else {
            base
        };
        let mut seams = SystemInterpreterSeams {
            system: self,
            world,
            now,
            drive: base,
            substate: None,
            actions: Vec::new(),
            dispatched: false,
        };
        let handled = match op {
            InterpOp::KeyEdge { action, down } => interp.on_action(&mut seams, action, down),
            InterpOp::MaybeStopCompletely => {
                interp.maybe_stop_completely(&mut seams);
                true
            }
            InterpOp::PlayerTeleported => {
                interp.player_teleported(&mut seams);
                true
            }
        };
        let dispatched = seams.dispatched;
        let drive = seams.drive;
        if !handled {
            if let InterpOp::KeyEdge { action, .. } = op {
                log::warn!(
                    "cmdInterp: unhandled input action {action:#x} (not a movement or emote-hash action)"
                );
            }
        }
        if dispatched {
            // Install the composed drive (the per-axis DoMotion/StopMotion
            // stream replaced merge_manual_edge — row 4).
            self.active_drive = Some(ActiveDriveState::manual(drive, None));
            let non_idle = !(drive.is_locomotion_idle() && drive.turning.is_none());
            // Row 6: non-idle interpreter drive cancels an active MoveTo
            // through the SAME flag the legacy lane uses (one consumer).
            if USE_MOVETO_DRIVER && non_idle {
                self.manual_moveto_cancel_pending = true;
            }
        }
        // Row 3: the CommandLists are held-keys truth — re-derive the raw
        // record every edge (even silent releases, which pop the lists).
        self.last_manual_drive = Some(Self::interp_held_snapshot(&interp, drive.gait));
        // Rows 12-13: forward the interpreter's effect stream + the
        // installed drive to the JS consumers (eviction first — the
        // renderer cuts, then re-bases on the new drive).
        self.drain_interp_effects(&mut interp);
        // death-1 (verify correction 2): the refused edge still "dispatches"
        // (LoseKeyboardFocus → SetHoldRun → minterp_set_hold_run), but its
        // idle DriveApplied would play Ready on the local rig — which the
        // JS death-hold guard accepts as a revival. While dead only the
        // server's Ready may revive, so the renderer event is withheld.
        if dispatched && !dead {
            self.cmd_interp_events
                .push(Self::drive_applied_event(&drive));
        }
        // Row 2: this lane never uses the FU5 deferred-TakeControl bit.
        debug_assert!(
            !self.pending_take_control,
            "cmdInterp handover violation: interpreter edge set pending_take_control (row 2)"
        );
        self.command_interpreter = Some(interp);
    }

    /// Rows 12-13 — map the interpreter's effect ledger into the
    /// JS-facing event stream (order preserved).
    fn drain_interp_effects(
        &mut self,
        interp: &mut super::command_interpreter::CommandInterpreter,
    ) {
        use super::command_interpreter::InterpEffect;
        for effect in interp.effects.drain(..) {
            self.cmd_interp_events.push(match effect {
                InterpEffect::ForwardSlotEvicted => CmdInterpEvent::ForwardSlotEvicted,
                InterpEffect::ControlReclaimed { via_use_time } => {
                    CmdInterpEvent::ControlReclaimed { via_use_time }
                }
            });
        }
    }

    /// Rows 12-13 — the installed composed drive as a JS event payload.
    fn drive_applied_event(drive: &MotionState) -> CmdInterpEvent {
        CmdInterpEvent::DriveApplied {
            forward: match drive.forward {
                Some(ForwardLocomotion::Forward) => 1,
                Some(ForwardLocomotion::Backstep) => -1,
                None => 0,
            },
            side: match drive.sidestep {
                Some(SidestepLocomotion::StrafeRight) => 1,
                Some(SidestepLocomotion::StrafeLeft) => -1,
                None => 0,
            },
            turn: match drive.turning {
                Some(Turn::Right) => 1,
                Some(Turn::Left) => -1,
                None => 0,
            },
            run: drive.gait == crate::client::movement_types::Gait::Run,
        }
    }

    /// Step 5 — drain the interp-lane event stream (wasm TickMovement
    /// arm; empty and allocation-free when the lane is off).
    pub(crate) fn take_cmd_interp_events(&mut self) -> Vec<CmdInterpEvent> {
        std::mem::take(&mut self.cmd_interp_events)
    }

    /// Wave-1 step 5 — the per-tick retail `CommandInterpreter::UseTime`
    /// pump (acclient.c:717595), `?cmdInterp=on` only: the FU-A
    /// autonomy-latch trigger — queued input (or auto_run) while
    /// server-controlled and physics-idle reclaims control WITHOUT a
    /// fresh edge (retail: held keys survive a leash because
    /// LoseControlToServer never clears the lists). The position-event
    /// half stays closed (row 9: the heartbeat is the tick's; the seam
    /// pins `cur_time` 0.0 + `player_position_event_ready` false).
    ///
    /// Only pumps an ALREADY-CONSTRUCTED interpreter: before the first
    /// key edge there are no lists and no auto_run — nothing to
    /// reclaim — so a flag-on session that never touches the keyboard
    /// stays inert. Reclaim timing is gated by the REAL
    /// `player_motions_pending` (post-flip wave: the local registry
    /// minterp queue — see the seam impl): pure control grabs reclaim
    /// next tick; a server-authored gesture holds the gate until its
    /// node drains (renderer notify or the completion-clock shim), then
    /// held keys revive WITHOUT a fresh edge — the retail post-anim
    /// reclaim. NOTE the tick order: the registry pump runs AFTER this
    /// pump, so a shim-drained gesture releases FU-A on the FOLLOWING
    /// tick (≤ one tick of lag, same class as the channel skew).
    fn pump_cmd_interp_use_time(&mut self, now: Instant, world: &mut WorldState) {
        if !self.cmd_interp_enabled() {
            return;
        }
        let Some(mut interp) = self.command_interpreter.take() else {
            return;
        };
        // Same honor-gated control mirror as the edge ingest (death-1:
        // dead ⇒ controlled, so the FU-A reclaim refuses while dead).
        let dead = self.local_player_dead_gated(world);
        interp.controlled_by_server =
            (interp.honor_autonomy_latch && world.scene.local_server_controlled()) || dead;
        let cast_lock_revive = self.cast_lock_revive_enabled();
        let base = self.interp_base_drive(&interp);
        let mut seams = SystemInterpreterSeams {
            system: self,
            world,
            now,
            drive: base,
            substate: None,
            actions: Vec::new(),
            dispatched: false,
        };
        interp.use_time(&mut seams);
        // SLOW-RUN (`?castLockRevive`): once the cast lock's scope closes, a
        // held W/S the lock left dead is re-applied (see the const).
        if cast_lock_revive {
            interp.revive_forward_after_cast_lock(&mut seams);
        }
        let dispatched = seams.dispatched;
        let drive = seams.drive;
        if dispatched {
            // The FU-A revival installs the composed drive exactly as
            // an edge does (rows 3/4/6). Retail sends nothing on a
            // use_time reclaim — and neither do we: the revival rides
            // the tick's edge-detector, which no-ops when the revived
            // intent matches the last sent one.
            self.active_drive = Some(ActiveDriveState::manual(drive, None));
            let non_idle = !(drive.is_locomotion_idle() && drive.turning.is_none());
            if USE_MOVETO_DRIVER && non_idle {
                self.manual_moveto_cancel_pending = true;
            }
            self.last_manual_drive = Some(Self::interp_held_snapshot(&interp, drive.gait));
        }
        // Rows 12-13: the pump's effects/drive reach JS the same way an
        // edge's do.
        self.drain_interp_effects(&mut interp);
        if dispatched {
            self.cmd_interp_events
                .push(Self::drive_applied_event(&drive));
        }
        debug_assert!(
            !self.pending_take_control,
            "cmdInterp handover violation: use_time set pending_take_control (row 2)"
        );
        self.command_interpreter = Some(interp);
    }

    /// F2 (batch-D `MOVE-F2-HOLDKEY`) — the base drive one interpreter
    /// session composes onto. The AXES carry from the last installed
    /// manual drive (retail: an edge dispatches ONE axis; the others keep
    /// their last-applied slots) — but the GAIT IS NOT AN AXIS.
    ///
    /// Retail keeps the gait in the minterp's PERSISTENT
    /// `raw_state.current_holdkey`: `CMotionInterp::adjust_motion`
    /// (acclient.c:343746) falls back to it whenever the per-command
    /// HoldKey is `HoldKey_Invalid` — `if (key == HoldKey_Invalid) v10 =
    /// v4->raw_state.current_holdkey; if (v10 == HoldKey_Run)
    /// apply_run_to_command(...)` (:343799-343804), and
    /// `apply_raw_movement` passes exactly those per-axis holdkeys
    /// (:344281-344294). The ONLY writer of that field is
    /// `CMotionInterp::set_hold_run` (:344492-344497), fed by
    /// `CommandInterpreter::SetHoldRun`'s `hold_run XOR UITogglesRun`
    /// (:716990-716991). So the persistent gait truth is the
    /// INTERPRETER's `hold_run`, never the last applied motion — which is
    /// what this reproduces via [`UI_TOGGLES_RUN`].
    ///
    /// Pre-F2 the gait was inherited from `active_drive`, so ANY
    /// non-interpreter drive installer poisoned it: one stray
    /// `ManualHeld(run=false)` — a plugin/script `setMovementInput`, the
    /// A14-I2 pursuit-end restore, the CLI lane — persisted Walk into
    /// every later key edge, with no way back but a Shift tap. That is the
    /// stuck-walk bug; the JS-side F1 guard is its stopgap. A Shift edge
    /// still walks: `set_hold_run` writes `hold_run` BEFORE the seam
    /// re-derives (`minterp_set_hold_run`), so the derivation and the
    /// dispatch agree within the edge.
    /// `SetHoldRun`'s XOR (acclient.c:716991) — `hold_run` is the SHIFT
    /// latch, so under the run-by-default option (M7, [`UI_TOGGLES_RUN`])
    /// `hold_run == false` reads **Run**.
    ///
    /// ONE source: [`Self::interp_base_drive`] dispatches through it and
    /// [`MovementSystem::movement_telemetry`] reports through it, so the
    /// oracle can never disagree with the drive about which gait was
    /// installed. Session 1 of the oracle read `hold_run` directly as the
    /// gait and mislabelled a genuine run as `"walk"` in the first parity
    /// report — the exact failure this collapses.
    fn gait_from_hold_run(hold_run: bool) -> crate::client::movement_types::Gait {
        use crate::client::movement_types::Gait;
        if hold_run != UI_TOGGLES_RUN {
            Gait::Run
        } else {
            Gait::Walk
        }
    }

    /// The local player's persistent hold-key gait — retail
    /// `raw_state.current_holdkey`, written only by `set_hold_run` from the
    /// interpreter's `hold_run` (see [`Self::gait_from_hold_run`]). Before
    /// the first key edge there is no interpreter yet; the player is then in
    /// the default (unshifted) state, which is Run under
    /// [`UI_TOGGLES_RUN`].
    fn current_hold_gait(&self) -> crate::client::movement_types::Gait {
        let hold_run = self
            .command_interpreter
            .as_ref()
            .map_or(false, |interp| interp.hold_run);
        Self::gait_from_hold_run(hold_run)
    }

    /// Gait for a MoveTo turn node with the directive's
    /// `hold_key_to_apply`: `CMotionInterp::adjust_motion`
    /// (acclient.c:343746) resolves HoldKey_Invalid (0) to
    /// `raw_state.current_holdkey`, and `apply_run_to_command`
    /// (:343439) scales TurnRight by 1.5 under HoldKey_Run (2).
    /// A server TurnTo never carries a hold key —
    /// `MovementParameters::UnPackNet` reads bitfield/speed/heading only
    /// (:346344) and the ctor leaves `hold_key_to_apply = 0` (:339437) —
    /// so it turns at the player's current gait.
    fn turn_gait_for_hold_key(&self, hold_key_to_apply: u32) -> crate::client::movement_types::Gait {
        use crate::client::movement_types::Gait;
        match hold_key_to_apply {
            2 => Gait::Run,
            1 => Gait::Walk,
            _ => self.current_hold_gait(),
        }
    }

    fn interp_base_drive(
        &self,
        interp: &super::command_interpreter::CommandInterpreter,
    ) -> MotionState {
        let gait = Self::gait_from_hold_run(interp.hold_run);
        match self.active_drive {
            Some(ActiveDriveState {
                intent: ActiveDriveIntent::Manual(state),
                ..
            }) => MotionState { gait, ..state },
            _ => MotionState {
                gait,
                ..MotionState::default()
            },
        }
    }

    /// Row 3 mirror — the interpreter's three list heads as a raw
    /// [`MotionState`] (held-keys truth for the slideCast capture, the
    /// jump standstill root, and the autorun restore).
    fn interp_held_snapshot(
        interp: &super::command_interpreter::CommandInterpreter,
        gait: crate::client::movement_types::Gait,
    ) -> MotionState {
        use super::motion_interp::{
            MOTION_RUN_FORWARD, MOTION_SIDESTEP_LEFT, MOTION_SIDESTEP_RIGHT, MOTION_TURN_LEFT,
            MOTION_TURN_RIGHT, MOTION_WALK_BACKWARDS, MOTION_WALK_FORWARD,
        };
        let forward = interp
            .substate_list
            .get_head()
            .and_then(|e| match e.command {
                MOTION_WALK_FORWARD | MOTION_RUN_FORWARD => Some(ForwardLocomotion::Forward),
                MOTION_WALK_BACKWARDS => Some(ForwardLocomotion::Backstep),
                _ => None,
            });
        let sidestep = interp
            .sidestep_list
            .get_head()
            .and_then(|e| match e.command {
                MOTION_SIDESTEP_LEFT => Some(SidestepLocomotion::StrafeLeft),
                MOTION_SIDESTEP_RIGHT => Some(SidestepLocomotion::StrafeRight),
                _ => None,
            });
        let turning = interp.turn_list.get_head().and_then(|e| match e.command {
            MOTION_TURN_LEFT => Some(Turn::Left),
            MOTION_TURN_RIGHT => Some(Turn::Right),
            _ => None,
        });
        MotionState {
            gait,
            forward,
            sidestep,
            turning,
            turn_speed: None,
        }
    }

    /// Build the drive `MotionState` from the local player's INTERPRETED
    /// motion state — retail `CMotionInterp::apply_interpreted_movement`
    /// (acclient.c:344147): the forward slot and the INDEPENDENT
    /// sidestep/turn slots each drive separately, direction carried by
    /// the signed speeds. A gesture/Ready forward slot maps to `None`
    /// (zero forward velocity via `get_state_velocity`, :343539); the
    /// sidestep/turn echo keeps flowing — slidecast. No registry entry
    /// yet = locomotion-idle. `gait`/`turn_speed` bookkeeping stays from
    /// the manual state (retail derives run from the style/holdkey;
    /// stance-speed parity is unaffected while speeds ride the wire as
    /// 1.0).
    fn interpreted_drive_state(
        interp: Option<&InterpretedState>,
        manual: MotionState,
    ) -> MotionState {
        let Some(interp) = interp else {
            return MotionState {
                forward: None,
                sidestep: None,
                turning: None,
                ..manual
            };
        };
        let forward = match interp.forward_command {
            // Locomotion commands drive with the signed speed.
            Some(InterpretedForwardCommand::WalkForward)
            | Some(InterpretedForwardCommand::RunForward) => Some(if interp.forward_speed < 0.0 {
                ForwardLocomotion::Backstep
            } else {
                ForwardLocomotion::Forward
            }),
            // FU6: a stored substate (cast gesture, crouch…) OWNS the
            // slot at zero locomotion — forward dies (the slidecast
            // asymmetry's load-bearing arm).
            Some(InterpretedForwardCommand::Substate(_)) | None => None,
        };
        let sidestep = interp.sidestep.then(|| {
            if interp.sidestep_speed < 0.0 {
                SidestepLocomotion::StrafeLeft
            } else {
                SidestepLocomotion::StrafeRight
            }
        });
        let turning = interp.turn.then(|| {
            if interp.turn_speed < 0.0 {
                Turn::Left
            } else {
                Turn::Right
            }
        });
        MotionState {
            forward,
            sidestep,
            turning,
            ..manual
        }
    }

    /// USE_CAST_MOVE per-axis edges (2026-07-03, mage-PvP strafecast) —
    /// retail's `CommandInterpreter` keeps ONE `CommandList` per axis
    /// and a key edge dispatches a SINGLE-axis `DoMotion`/`StopMotion`
    /// (`AddCommand` acclient.c:717429 pushes onto that axis's list;
    /// `NukeCommand` :717458 pops and re-dispatches the next stacked
    /// head of the SAME axis — head-wins; `HandleKeyboardCommand`
    /// routes one motion). An edge therefore never re-applies the OTHER
    /// held axes: a strafe/turn tap mid-gesture must NOT resurrect a
    /// held W — the gesture keeps the single forward slot until a
    /// FORWARD edge evicts it (`ApplyMotion` :332890/:332759). Only a
    /// full raw re-apply at EVENT boundaries (`apply_raw_movement`
    /// :344259 — landing, exhaustion, gesture MotionDone) revives every
    /// held key, and vanilla ACE's zero-gap windup cadence has no such
    /// boundary mid-cast.
    ///
    /// Merge: axes whose RAW value changed in this edge take the new
    /// raw value; unchanged axes carry the current effective drive
    /// (the interpreted mapping while the latch was low, else the
    /// previous manual effective state). No prior raw state (first
    /// input ever) = the full new state.
    fn merge_manual_edge(
        base: MotionState,
        prev_raw: Option<MotionState>,
        new_raw: MotionState,
    ) -> MotionState {
        let Some(prev) = prev_raw else {
            return new_raw;
        };
        let turn_edge =
            prev.turning != new_raw.turning || prev.turn_speed != new_raw.turn_speed;
        MotionState {
            forward: if prev.forward != new_raw.forward {
                new_raw.forward
            } else {
                base.forward
            },
            sidestep: if prev.sidestep != new_raw.sidestep {
                new_raw.sidestep
            } else {
                base.sidestep
            },
            turning: if turn_edge { new_raw.turning } else { base.turning },
            turn_speed: if turn_edge {
                new_raw.turn_speed
            } else {
                base.turn_speed
            },
            ..new_raw
        }
    }

    /// A14-I3 (`?retailRunKeys=on`) — overlay the retail autorun
    /// command onto a held manual state: `ApplyCurrentMovement`'s
    /// `auto_run` branch issues forward (cmd 0x45000005) with
    /// `hold_run=1` (acclient.c:717038-717064), ignoring the
    /// SubstateList's forward/backstep, while the Turn/Sidestep lists
    /// still apply afterward (:717066+). Mirror: force
    /// `forward=Forward` + `gait=Run`, preserve sidestep/turn.
    fn overlay_auto_run(base: MotionState) -> MotionState {
        use crate::client::movement_types::{ForwardLocomotion, Gait};
        MotionState {
            gait: Gait::Run,
            forward: Some(ForwardLocomotion::Forward),
            ..base
        }
    }

    /// A14-I3 — retail `CommandInterpreter::SetAutoRun`
    /// (acclient.c:718254-718292) + the `ApplyCurrentMovement`
    /// re-issue it triggers (:717027-717064). Same-value calls no-op
    /// (the `(val == 0) != (auto_run == 0)` edge guard, :718263).
    ///
    /// ON: cancels any S10 pursuit WITHOUT a manual restore (retail
    /// SetAutoRun(1) runs the StopMoveTo callback first, :718268)
    /// and installs the overlaid forward+Run drive. OFF: falls back
    /// to the held manual state (retail: ApplyCurrentMovement
    /// re-reads the SubstateList head, else Ready) — the recorded
    /// `last_manual_drive`, or idle when none. Reached only through
    /// the wasm `setAutoRun` bridge, which JS calls only under the
    /// default-off `?retailRunKeys=on` flag.
    pub(crate) fn set_auto_run(&mut self, on: bool) {
        if on == self.auto_run {
            return;
        }
        self.auto_run = on;
        let base = self.last_manual_drive.unwrap_or_default();
        if on {
            self.pending_pursuit_commands
                .push(PendingPursuitCommand::Cancel {
                    restore_manual: false,
                });
            self.active_drive = Some(ActiveDriveState::manual(
                Self::overlay_auto_run(base),
                None,
            ));
        } else {
            self.active_drive = Some(ActiveDriveState::manual(base, None));
        }
    }

    /// streaming-teleport-2 (2026-10-08 follow-ups, `?teleportHook`) — the
    /// LOCAL player's teleport landed (the destination pose was applied):
    /// queue retail's teleport hook for the next tick (it needs world
    /// access). The wasm runtime calls this from its seq-matched
    /// TeleportArrived edge (`session/messages/position.rs`); the native
    /// runtime arms at `PlayerTeleport` and fires on the next self
    /// UpdatePosition ([`Self::arm_teleport_hook`]).
    pub(crate) fn player_teleported(&mut self) {
        self.queued_drive_commands
            .push(QueuedDriveCommand::PlayerTeleported);
    }

    /// streaming-teleport-2 — native runtime: a `PlayerTeleport` arrived;
    /// the hook fires with the next self UpdatePosition (the destination).
    pub(crate) fn arm_teleport_hook(&mut self) {
        self.teleport_hook_armed = true;
    }

    /// streaming-teleport-2 — native runtime: a self UpdatePosition was
    /// applied; fire the hook armed by the preceding `PlayerTeleport`.
    pub(crate) fn fire_armed_teleport_hook(&mut self) {
        if std::mem::take(&mut self.teleport_hook_armed) {
            self.player_teleported();
        }
    }

    /// streaming-teleport-2 — retail `SmartBox::PlayerPositionUpdated(
    /// teleporting=1)` for the local player (acclient.c:144695-144712):
    ///
    /// 1. `CPhysicsObj::teleport_hook` (:322237-322266):
    ///    `MovementManager::CancelMoveTo(0x3C)` — any local MoveTo (S10
    ///    pursuit or server-commanded) ends with ITeleported (the pending
    ///    pursuit entry, applied later this tick) — and
    ///    `PositionManager::UnStick`. Its StopInterpolating / UnConstrain /
    ///    ClearTarget halves are not mirrored here: the destination
    ///    UpdatePosition that triggers this already re-anchors the local
    ///    pose and leash (retail re-runs `ConstrainTo` right after
    ///    `TeleportPlayer`, :145199-145201).
    /// 2. `CommandInterpreter::PlayerTeleported` (:716924): `SetAutoRun(0,1)`
    ///    + `SendMovementEvent`. Autorun lives in two carriers here: this
    ///    system's `auto_run` overlay (the `setAutoRun` key bridge) is
    ///    dropped first — the drive falls back to the held keys, as retail's
    ///    ApplyCurrentMovement re-reads the SubstateList — then, on the
    ///    interpreter lane, the interpreter's own `PlayerTeleported` runs
    ///    (clears its `auto_run`, sends the movement event). On the legacy
    ///    lane the drive change rides the usual send edge.
    fn apply_player_teleported(&mut self, now: Instant, world: &mut WorldState) {
        self.pending_pursuit_commands
            .push(PendingPursuitCommand::Teleported);
        world.scene.unstick_local_player();
        self.set_auto_run(false);
        if self.cmd_interp_enabled() {
            self.ingest_interp_op(InterpOp::PlayerTeleported, now, world);
        }
    }

    // ------------------------------------------------------------------
    // A14-I4 (W3+ S11) — charge clock ownership + single send boundary.
    // Retail shape: `ClientCombatSystem::CommenceJump` (press) →
    // `GetPowerBarLevel`/`GetJumpPowerLevel` (UI read) → `DoJump`
    // (release: FinishJump FIRST, then validate, then ONE JumpPack ctor
    // + counter-stamped send), acclient.c:408033-408227.
    // ------------------------------------------------------------------

    /// Press-time half — retail `CommenceJump`
    /// (acclient.c:408033-408078). The standstill-root axes check reads
    /// the active MANUAL drive (retail: `forward_command == Ready && no
    /// sidestep && no turn`, acclient.c:343864-343870) — not JS.
    pub(crate) fn jump_charge_commence(
        &mut self,
        now: Instant,
        world: &mut WorldState,
    ) -> std::result::Result<(), JumpRefusal> {
        let manual_axes_idle = match self.active_drive.map(|active| active.intent) {
            Some(ActiveDriveIntent::Manual(state)) => {
                if self.auto_run {
                    // Autorun is locomotion (the overlay forces
                    // forward=Run) — never a standstill.
                    false
                } else {
                    // Retail reads the HELD keys (:343864-343870). The
                    // castMove per-axis merge can suppress a held key
                    // from the EFFECTIVE drive (the gesture owns the
                    // slot), but a physically held key still denies the
                    // standstill root — read the raw record.
                    let raw = self.last_manual_drive.unwrap_or(state);
                    raw.is_locomotion_idle() && raw.turning.is_none()
                }
            }
            Some(ActiveDriveIntent::Autonomous(_)) => false,
            None => true,
        };
        let load_gate = self.jump_load_gate_enabled();
        self.jump_charge
            .commence(now, world, manual_axes_idle, load_gate)
    }

    /// UI read — retail `GetJumpPowerLevel` (acclient.c:408081-408104):
    /// `0.0` when no charge is pending, else the bar level floored at
    /// `MIN_JUMP_EXTENT`. Published to the JS bar via the wasm
    /// `jumpChargeLevel()` shadow getter each TickMovement.
    pub(crate) fn jump_charge_power(&self, now: Instant, world: &WorldState) -> f32 {
        self.jump_charge.power(now, world)
    }

    /// Abort — retail `ACCmdInterp::FinishJump` shim →
    /// `ClientCombatSystem::FinishJump` (acclient.c:435853-435863,
    /// :407625-407648). Clears the charge + standstill root without
    /// jumping (blur analog).
    pub(crate) fn jump_charge_abort(&mut self, world: &mut WorldState) {
        self.jump_charge.finish(world);
    }

    /// Release-time half — retail `ClientCombatSystem::DoJump`
    /// autonomous branch (acclient.c:408146-408227). Body = the legacy
    /// wasm `SessionCommand::Jump` recv-arm logic MOVED (not rewritten)
    /// into the movement crate, with the pack constructed by
    /// [`build_jump`] (the A13 single-builder pattern) and dispatched
    /// via the one counter-stamped funnel `Session::send_action`
    /// (send.rs `game_action_sequence` ↔ retail OrderHdr
    /// `GetNextUICounter`). Side effect: the cli gains a jump
    /// capability for free (A13 §2 — no cli wiring in this item).
    pub(crate) async fn execute_jump_release(
        &mut self,
        now: Instant,
        world: &mut WorldState,
        session: &mut dyn ActionSink,
    ) -> Result<JumpOutcome> {
        use holtburger_world::context::WorldContextExt;

        // G-7 / F1-6 — capture the charge root BEFORE release()'s
        // FinishJump clears it; the launch-velocity choice below keys
        // off it (retail reads get_leave_ground_velocity AFTER
        // FinishJump too — the interpreted intent survives the clear).
        let charged_long_jump = world.player.standing_long_jump_charge;

        // Retail ordering (acclient.c:408164-408179): jump_pending
        // check → extent read → FinishJump → THEN validate. A refused
        // release still clears the charge + root.
        let Some(extent) = self.jump_charge.release(now, world) else {
            return Ok(JumpOutcome::NotCharging);
        };

        // Release gates — ADJ-10 (step-5 cleanup): ONE owner, retail
        // `CMotionInterp::jump_is_allowed` (acclient.c:344224-344256 →
        // :343922-343974), env-resolved for the local player exactly as
        // the previous inline chain did: grounded ≡ `!is_airborne`
        // (creature + gravity), constraint from the `?retailLeash`
        // budget, queue-head `jump_error_code` from the SAME
        // `pending_jump_error` input, posture from the server-echoed
        // substate. The stamina weenie seam resolves PERMISSIVE (no
        // stamina refusal) — the zero-stamina FOLD below is the retail
        // InqJumpVelocity arm (acclient.c:443838-443839), not a refusal.
        // R1 motioninterp-2 (2026-10-08): the `CanJump` seam is LIVE —
        // retail `CACQualities::CanJump` = load < 2.0 (acclient.c:442878)
        // → 73 from `jump_charge_is_allowed`, so the order is retail's
        // 36 → 71 → queue head → 73 → 72 (`?jumpLoadGate=off` restores
        // the permissive `can_jump: true` seam).
        let allow_env = super::motion_interp::JumpAllowEnv {
            weenie_noncreature: false,
            has_gravity: true,
            // USE_WALKABLE_LANDING_GROUND (2026-07-28, COL-17): retail's gate is
            // `(transient_state & 1) && transient_state & 2` — CONTACT *and*
            // ON_WALKABLE (`CMotionInterp::jump_is_allowed`, acclient.c:343941).
            // `!is_airborne` alone only carries the CONTACT half, so a mover that
            // had come to rest against a too-steep face could re-jump off it and
            // ratchet up a cliff. ON_WALKABLE is `N.z >= floor_z` on the STORED
            // contact plane (retail `SetPositionInternal`, acclient.c:322598-
            // 322604). Conservative on `None`: a grounded mover with no explicit
            // plane (terrain snap paths that record none) keeps the old answer, so
            // this can only ever REFUSE a jump we can prove is on a steep support —
            // never refuse a legitimate one on flat ground.
            on_walkable_contact: !world.player.is_airborne
                && (!self.walkable_landing_ground_enabled()
                    || world.player.last_contact_plane.is_none_or(|(plane, _)| {
                        plane.normal.z >= holtburger_world::spatial::FLOOR_Z
                    })),
            fully_constrained: world.local_player_fully_constrained(),
            forward_substate: world.player.current_substate,
            can_jump: !self.jump_load_gate_enabled() || world.player_can_jump(),
            has_weenie: false,
            jump_stamina_ok: true,
        };
        let refusal_code = self.local_motion_interp.jump_is_allowed(extent, &allow_env);
        if refusal_code != 0 {
            return Ok(JumpOutcome::Refused(JumpRefusal::from_code(refusal_code)));
        }

        // vz / stamina — moved verbatim from the legacy wasm Jump arm.
        // Burden flows from ACE's `EncumbranceSystem.GetBurden` via
        // `WorldContextExt::player_burden`; fallback 0.5 keeps
        // BurdenMod = 1.0 when attributes haven't hydrated yet.
        //
        // R1 motioninterp-5 (2026-10-08): the jump skill is retail
        // `InqJumpVelocity`'s COMPOSED value (acclient.c:443773-443848) —
        // wire Jump `current` + LumAugAllSkills / JackOfAllTrades (+5) /
        // LumAugSkilledSpec (specialized) — not the bare wire value
        // (`player_composed_jump_skill`). The zero-stamina fold below runs
        // AFTER the composition, as in retail.
        let jump_skill = world.player_composed_jump_skill().unwrap_or(100);
        let burden = world.player_burden().unwrap_or(0.5);
        // Retail PK arm (acclient.c:442887): PlayerKillerStatus in
        // {4, 64} AND LastPkAttackTimestamp + 20 s > now.
        //
        // Domain pin (P4.2 follow-up F3, 2026-07-27): ACE writes
        // `LastPkAttackTimestamp` in UNIX seconds (Player_Combat.cs:998,
        // `Time.GetUnixTime()` ≈ 1.79e9 today), while the world clock
        // (`current_server_time()`) is the PACKET-clock domain — ACE
        // `Timers.PortalYearTicks`, seconds since the 2017-01-31 retail
        // sunset (≈ 3.0e8 today). Comparing the Unix property against
        // the PY packet clock leaves `timestamp + 20 > now` permanently
        // true for any PK who ever attacked (PY "now" << Unix stamp),
        // so this callsite is deliberately pinned to the local Unix
        // wall clock: `web_time` = std `SystemTime` on native,
        // `Date.now()` on wasm — the same domain ACE stamped.
        let unix_now_seconds = web_time::SystemTime::now()
            .duration_since(web_time::UNIX_EPOCH)
            .map(|d| d.as_secs_f64())
            .unwrap_or(0.0);
        let pk = world.player_pk_jump_stamina_arm(unix_now_seconds);
        let cost = holtburger_world::player::PlayerState::jump_stamina_cost(extent, burden, pk);
        // Retail's zero-stamina fold (acclient.c:443838-443839):
        // jumpSkill treated as 0 in InqJumpVelocity → min-clamp hop,
        // so an exhausted player still pops a tiny jump.
        let stamina_current = world
            .player
            .vitals
            .get(&holtburger_common::stats::VitalType::Stamina)
            .map(|v| v.current)
            .unwrap_or(0);
        let exhausted = stamina_current == 0;
        let effective_skill =
            holtburger_world::player::PlayerState::exhausted_jump_skill(jump_skill, stamina_current);
        let vz = holtburger_world::player::PlayerState::compute_jump_velocity_z(
            extent,
            burden,
            effective_skill,
        );
        // A successful jump is a fresh AUTONOMOUS motion — retail
        // `ClientCombatSystem::DoJump` autonomous branch
        // (acclient.c:408146) → `CMotionInterp::jump`, and
        // `LeaveGround`/`HitGround` re-run `apply_current_movement`
        // in the raw path (:344457/:344429) — "jump resets the
        // movement lock". FU5: it is also an input command — retail
        // `TakeControlFromServer` (:716934-716953) fires inline.
        self.last_move_was_autonomous = true;
        if world.scene.local_server_controlled() {
            world.scene.set_local_server_controlled(false);
            world.stop_local_player_interpolation();
        }
        world.player.begin_jump(vz);
        // Deduct stamina locally (server is canonical; ACE broadcasts a
        // vital update soon after).
        if !exhausted {
            let new_current = (stamina_current as i32 - cost as i32).max(0) as u32;
            world.player.update_vital_current(
                holtburger_common::stats::VitalType::Stamina as u32,
                new_current,
                &mut Vec::new(),
            );
        }

        // Launch planar velocity: a charged (rooted) release launches
        // with the interpreted INTENT (`get_leave_ground_velocity` —
        // what the held keys at release WOULD produce); else the
        // runtime kinematics fallback. begin_jump deliberately leaves
        // current_planar_velocity untouched, so install the intent
        // there for the airborne trajectory lock.
        //
        // R1 motioninterp-1 (2026-10-08, `USE_JUMP_LAUNCH_CAP`): under a
        // MANUAL drive both arms are replaced by retail's
        // `get_leave_ground_velocity` — `CMotionInterp::LeaveGround`
        // (acclient.c:344457-344489) runs it for EVERY jump, charged or
        // not: the state velocity CAPPED at `4.0 × run_rate`
        // (`get_state_velocity`, :343539-343594). The integrator fallback is
        // passed as zero because a jump's `vz > 0.0002` disables retail's
        // physics-velocity fallback (:343826): a no-key release launches
        // (0,0,vz) even mid residual slide or after a standstill charge.
        // An autonomous (MoveTo) drive, or no pose/capabilities, keeps the
        // two legacy arms below; so does `?jumpLaunchCap=off`.
        let capped_launch = if self.jump_launch_cap_enabled()
            && let Some(ActiveDriveIntent::Manual(state)) =
                self.active_drive.map(|active| active.intent)
            && let Some(pose) = world.local_player_runtime_pose()
            && let Ok(capabilities) = world.resolve_self_movement_capabilities()
        {
            Some(leave_ground_velocity_for_state(
                pose.rotation.to_heading(),
                state,
                &capabilities,
                Vector3::zero(),
            ))
        } else {
            None
        };
        let lateral_velocity = if let Some(launch) = capped_launch {
            world.player.current_planar_velocity = Vector3::new(launch.x, launch.y, 0.0);
            Vector3::new(launch.x, launch.y, vz)
        } else if charged_long_jump && let Some(intent_v) = self.manual_intent_velocity(world) {
            world.player.current_planar_velocity = Vector3::new(intent_v.x, intent_v.y, 0.0);
            Vector3::new(intent_v.x, intent_v.y, vz)
        } else {
            world
                .local_player_runtime_kinematics()
                .map(|(_, v, _)| Vector3::new(v.x, v.y, vz))
                .unwrap_or(Vector3::new(0.0, 0.0, vz))
        };

        // Bug 19 (2026-10-07): the JumpPack velocity is in the player's LOCAL
        // frame. Retail `DoJump` packs `get_local_physics_velocity`
        // (acclient.c:408180-408193; OpenAC PlayerMovementController.cs
        // :1825-1833) and ACE applies it with `set_local_velocity`
        // (Player.cs:913/938 → PhysicsObj `Position.LocalToGlobalVec`). Ours
        // sent the WORLD-frame launch velocity, so the server's arc (and every
        // observer's view of the jump) was rotated by the jumper's heading;
        // only a heading-0 jump went the right way. The local trajectory above
        // stays world-frame.
        let lateral_velocity = match world
            .local_player_runtime_pose()
            .map(|p| p.rotation)
        {
            Some(q) => {
                let l = q
                    .conjugate()
                    .rotate_vector(Vector3::new(lateral_velocity.x, lateral_velocity.y, 0.0));
                Vector3::new(l.x, l.y, lateral_velocity.z)
            }
            None => lateral_velocity,
        };
        if self.jump_pack_logs.get() < 20 {
            self.jump_pack_logs.set(self.jump_pack_logs.get() + 1);
            // warn: the wasm console logger routes WARN and above only.
            log::warn!(
                "[jump-pack] extent={:.2} local=({:.2},{:.2},{:.2})",
                extent,
                lateral_velocity.x,
                lateral_velocity.y,
                lateral_velocity.z,
            );
        }
        // The single pack ctor + the one counter-stamped funnel
        // (retail acclient.c:408180-408193).
        let data = build_jump(world, extent, lateral_velocity);
        session
            .send_action(GameAction::Jump(Box::new(data)))
            .await?;

        Ok(JumpOutcome::Jumped {
            extent,
            vz,
            jump_skill,
            burden,
        })
    }

    /// A6-T1/T2 — the effective transition-pipeline predicate, used at
    /// every consumption site (the T1 swap in
    /// [`Self::advance_local_pose_for_manual_drive_slice`] and the T2
    /// spine arm in `client/simulation.rs`).
    pub(crate) fn unified_transition_enabled(&self) -> bool {
        USE_UNIFIED_TRANSITION || self.unified_transition_runtime
    }

    /// Phase 3 B4 — the effective faithful-transition predicate, threaded to the
    /// two `find_transitional_position` call sites (the T2 spine arm in
    /// `client/simulation.rs` and the T1 manual slice in
    /// [`Self::finish_manual_slice_via_transition`]) via the dispatcher.
    pub(crate) fn faithful_transition_enabled(&self) -> bool {
        USE_FAITHFUL_TRANSITION || self.faithful_transition_runtime
    }

    /// FU-3 — the effective faithful-driver entity-collision predicate, read at
    /// the live faithful slice ([`Self::finish_manual_slice_via_transition`]).
    /// Meaningful ONLY when [`Self::faithful_transition_enabled`] is also on (it
    /// fills the faithful driver's dynamic-entity gap).
    pub(crate) fn faithful_entity_collision_enabled(&self) -> bool {
        USE_FAITHFUL_ENTITY_COLLISION || self.faithful_entity_collision_runtime
    }

    /// Phase 3 Phase D — the effective OUTDOOR-faithful predicate. Read ONLY
    /// when [`Self::faithful_transition_enabled`] is also on (it gates the
    /// outdoor branch INSIDE the faithful bridge); WS4 threads it as the
    /// `faithful_outdoor` dispatch arg. The runtime carrier OVERRIDES the const
    /// default, so `?faithfulOutdoor=off` can roll the outdoor path back to the
    /// heightfield even while [`USE_FAITHFUL_OUTDOOR`] is `true`.
    pub(crate) fn faithful_outdoor_enabled(&self) -> bool {
        self.faithful_outdoor_runtime.unwrap_or(USE_FAITHFUL_OUTDOOR)
    }

    /// Phase 3 Phase E1 / WS-D — the effective STEP-UP-climb predicate. Read ONLY
    /// when [`Self::faithful_transition_enabled`] is also on (the climb only
    /// exists inside the faithful driver); threaded as the `faithful_stepup`
    /// dispatch arg. The runtime carrier OVERRIDES the const default, so
    /// `?stepUp=off` can roll climbing back to stop-at-base even while
    /// [`USE_FAITHFUL_STEPUP`] is `true`.
    pub(crate) fn faithful_stepup_enabled(&self) -> bool {
        self.faithful_stepup_runtime.unwrap_or(USE_FAITHFUL_STEPUP)
    }

    /// (2026-06-30) — the effective outdoor static/building grounded-latch
    /// predicate. Read ONLY when [`Self::faithful_transition_enabled`] is also on
    /// (the latch lives in the faithful driver); baked into
    /// `TransitionGates::outdoor_static_grounding` at the dispatch site. The
    /// runtime carrier OVERRIDES the const, so `?roofGrounding=off` rolls back to
    /// the indoor-only latch even while [`USE_OUTDOOR_STATIC_GROUNDING`] is `true`.
    pub(crate) fn outdoor_static_grounding_enabled(&self) -> bool {
        self.outdoor_static_grounding_runtime
            .unwrap_or(USE_OUTDOOR_STATIC_GROUNDING)
    }

    /// Phase 3 Phase D (Option C) — the effective building/static OVERLAP
    /// registration predicate, read by the per-cell static-BSP bake (WS7/WS8).
    /// The runtime carrier OVERRIDES the const default, so `?buildingOverlap=off`
    /// reproduces the retail home-cell-only behavior (the A/B bug-repro arm)
    /// even while [`USE_BUILDING_OVERLAP`] is `true`.
    pub(crate) fn building_overlap_enabled(&self) -> bool {
        self.building_overlap_runtime.unwrap_or(USE_BUILDING_OVERLAP)
    }

    pub(crate) fn note_server_controlled_movement_started(&mut self) {
        self.suppress_frontend_autonomous_once = true;
    }

    pub(crate) fn set_server_controlled_projection(
        &mut self,
        projection: ServerControlledProjection,
    ) {
        self.server_controlled_projection = Some(projection);
        // Track B1 — stamp the install time so the per-tick reconcile can
        // abandon a projection the server never closes out (dropped
        // Stop/Invalid) after `SERVER_PROJECTION_MAX_AGE`.
        self.server_controlled_projection_installed_at = Some(Instant::now());
    }

    pub(crate) fn clear_server_controlled_projection(&mut self) {
        self.server_controlled_projection = None;
        self.server_controlled_projection_installed_at = None;
    }

    /// F2 ([`USE_SERVER_MOVETO_DRIVER`]) — queue a SERVER-commanded
    /// MoveTo (wire type 6/7) for the LOCAL player onto the faithful
    /// driver, replacing whatever the projection lane would have done.
    ///
    /// Queued rather than installed inline so it lands in the same
    /// `tick` phase as the S10 pursuit entries
    /// (`apply_pending_pursuit_commands_inner`) — that phase already
    /// owns the retail `PerformMovement` preamble (`CancelMoveTo(0x36)`
    /// + `unstick_from_object`, acclient.c:346123-346127) and the
    /// same-tick manual-input arbitration (raw input cancels a MoveTo,
    /// :339240).
    ///
    /// `object_radius`/`object_height` are the caller-resolved target
    /// physics dims retail reads off `CPartArray` (0.0 fallback,
    /// :319808-319817); they feed both the `UseSpheres` cylinder metric
    /// and the arrival `StickTo` (:345553-345566).
    pub(crate) fn enqueue_server_controlled_moveto(
        &mut self,
        target: Option<Guid>,
        cell_id: Guid,
        position: holtburger_common::math::Vector3,
        object_radius: f32,
        object_height: f32,
        params: MovementParameters,
        run_forward_speed_mps: f32,
        speed_modifier: f32,
    ) {
        self.pending_pursuit_commands
            .push(PendingPursuitCommand::ServerMoveTo {
                target,
                cell_id,
                position,
                object_radius,
                object_height,
                params,
                drive: ServerMoveToDrive {
                    run_forward_speed_mps,
                    speed_modifier,
                },
            });
    }

    fn clear_autonomous_position_heartbeat_schedule(&mut self) {
        self.next_autonomous_position_heartbeat_at = None;
    }

    pub(crate) fn arm_autonomous_position_heartbeat_schedule(
        &mut self,
        now: Instant,
        world: &WorldState,
    ) {
        self.refresh_autonomous_position_heartbeat_schedule(now, world);
    }

    fn refresh_autonomous_position_heartbeat_schedule(&mut self, now: Instant, world: &WorldState) {
        self.next_autonomous_position_heartbeat_at = has_autonomous_position_sync_target(world)
            .then_some(now + AUTONOMOUS_POSITION_HEARTBEAT_INTERVAL);
    }

    /// R1 outbound-2 (2026-10-08) — retail `SendMovementEvent`
    /// (acclient.c:718142-718196) stamps ONLY `last_sent_position_time`
    /// after a MoveToState (:718190-718191): the position-event window
    /// restarts, while `last_sent_position` / `last_sent_contact_plane`
    /// stay as they were. So for 1 s after any MoveToState the AP gate is in
    /// its cell/plane-only branch, and starting to move does not cost an
    /// extra AP (+ observer UpdatePosition broadcast) a few ticks later.
    /// Called after every successful MoveToState send; a no-op under
    /// `?apRetailGate=off`.
    fn note_movement_event_sent(&mut self, now: Instant, world: &WorldState) {
        self.last_move_to_state_sent_at = Some(now);
        if self.retail_position_event_gate_enabled() {
            self.refresh_autonomous_position_heartbeat_schedule(now, world);
        }
    }

    pub(crate) fn enqueue_drive_intent(&mut self, intent: PlayerDriveIntent, now: Instant) {
        let _ = now;
        let command = match intent {
            PlayerDriveIntent::ManualHeld(state) => QueuedDriveCommand::ManualSet(state),
            PlayerDriveIntent::ManualPulse { state, duration } => {
                QueuedDriveCommand::ManualPulse { state, duration }
            }
            PlayerDriveIntent::Autonomous(intent) => QueuedDriveCommand::Autonomous(intent),
            PlayerDriveIntent::ArriveAtPose { pose } => QueuedDriveCommand::ArriveAtPose { pose },
            PlayerDriveIntent::SnapFacing { heading } => QueuedDriveCommand::SnapFacing { heading },
            PlayerDriveIntent::Stop => QueuedDriveCommand::Stop,
            PlayerDriveIntent::PursueObject {
                target,
                object_radius,
                object_height,
                run,
            } => QueuedDriveCommand::Pursue {
                target,
                object_radius,
                object_height,
                run,
            },
            PlayerDriveIntent::TurnToObject { target } => {
                QueuedDriveCommand::PursuitTurnToObject { target }
            }
            PlayerDriveIntent::TurnToHeading { heading } => {
                QueuedDriveCommand::PursuitTurnToHeading { heading }
            }
            PlayerDriveIntent::CancelPursuit => QueuedDriveCommand::CancelPursuit,
            PlayerDriveIntent::MoveToPosition {
                cell_id,
                position,
                run,
            } => QueuedDriveCommand::MoveToPosition {
                cell_id,
                position,
                run,
            },
        };

        self.queued_drive_commands.push(command);
    }

    pub(crate) fn enqueue_transient_motion(
        &mut self,
        command: InterpretedMotionCommand,
        motion_style: MotionStyle,
    ) {
        self.queued_drive_commands
            .push(QueuedDriveCommand::Transient(TransientMotionIntent {
                command,
                motion_style,
            }));
    }

    fn ingest_drive_command(&mut self, command: QueuedDriveCommand, now: Instant, local_guid: Guid) {
        match command {
            QueuedDriveCommand::ManualSet(state) => {
                // USE_CAST_MOVE — a fresh manual-input EDGE is retail's
                // `CPhysicsObj::DoMotion` / `StopMotion`
                // (`last_move_was_autonomous = 1`, acclient.c:317325 /
                // :317364 — press AND release both count): raw input
                // takes back over from the server-played interpreted
                // state until the next non-autonomous motion message
                // re-lowers the latch. Only a CHANGED state counts (a
                // re-send of the identical held axes is not an input
                // edge — retail's CommandInterpreter stacks are
                // edge-driven, :717102/:717429, a held key never
                // re-fires), so holding W does not silently defeat a
                // cast gesture — you must actively re-press ("fight the
                // cast").
                let prev_raw = self.last_manual_drive;
                // Read BEFORE the latch raise below — "was the
                // interpreted state driving when this edge arrived".
                let was_interpreted = self.interpreted_movement_active();
                if prev_raw != Some(state) {
                    self.last_move_was_autonomous = true;
                    self.pending_take_control = true;
                }
                // A14-I2 (S10 A.3) — record EVERY manual set for the
                // pursuit-end restore. Pure bookkeeping, ungated.
                self.last_manual_drive = Some(state);
                let non_idle = !(state.is_locomotion_idle() && state.turning.is_none());
                // A3-D3 driver M4.5 — non-idle manual input cancels an
                // active MoveTo (retail apply_raw_movement →
                // cancel_moveto(0x36), acclient.c:317421-317427 →
                // :339240-339246). Flag-consumed by the gated shim.
                // Cast-movement fix 2: only an input EDGE cancels (a held
                // key re-sent unchanged issues no DoMotion in retail).
                let edge = prev_raw != Some(state);
                if USE_MOVETO_DRIVER && non_idle && (edge || !self.retail_moveto_cancel_enabled()) {
                    self.manual_moveto_cancel_pending = true;
                }
                // A14-I2 — while an S10 pursuit steers, an IDLE manual
                // set (all keys released) is recorded but does NOT
                // stomp the steering drive (retail: key release does
                // not abort a MoveTo, acclient.c:345171 CleanUp-only
                // end). Non-idle still takes over (cancel above).
                if !(self.local_pursuit_engaged && !non_idle) {
                    // USE_CAST_MOVE per-axis edges (2026-07-03) — see
                    // [`Self::merge_manual_edge`]: only the CHANGED
                    // axes take the new raw value; unchanged held axes
                    // carry the current effective drive (a strafe tap
                    // mid-gesture does not resurrect a held W). `=off`
                    // keeps the full-state install.
                    let effective = if self.cast_move_enabled() {
                        let base = if was_interpreted {
                            Self::interpreted_drive_state(
                                self.movement_managers
                                    .get(&local_guid)
                                    .and_then(|manager| manager.motion_interp_ref())
                                    .map(|minterp| &minterp.interpreted_state),
                                state,
                            )
                        } else if let Some(ActiveDriveState {
                            intent: ActiveDriveIntent::Manual(prev_effective),
                            ..
                        }) = self.active_drive
                        {
                            prev_effective
                        } else {
                            state
                        };
                        Self::merge_manual_edge(base, prev_raw, state)
                    } else {
                        state
                    };
                    // A14-I3 — while `auto_run`, the effective drive
                    // keeps forward+Run regardless of the held
                    // forward/backstep keys (retail
                    // ApplyCurrentMovement prefers auto_run over the
                    // SubstateList, acclient.c:717038-717050;
                    // NukeCommand suppresses substate pops while
                    // auto_run, :717472). Sidestep/turn pass through.
                    // `last_manual_drive` above keeps the RAW state so
                    // toggling autorun off restores the actual keys.
                    let effective = if self.auto_run {
                        Self::overlay_auto_run(effective)
                    } else {
                        effective
                    };
                    self.active_drive = Some(ActiveDriveState::manual(effective, None));
                }
            }
            QueuedDriveCommand::ManualPulse { state, duration } => {
                // Local motion command — retail `DoMotion` raises the
                // autonomy latch (acclient.c:317325).
                self.last_move_was_autonomous = true;
                self.pending_take_control = true;
                self.active_drive = Some(ActiveDriveState::manual(state, Some(now + duration)));
            }
            QueuedDriveCommand::Autonomous(intent) => {
                // Client-side steering (S10 pursuit) issues autonomous
                // DoMotions in retail — the latch rises with them.
                self.last_move_was_autonomous = true;
                self.active_drive = Some(ActiveDriveState::autonomous(intent));
                // F2 — this drive is not the server MoveTo's steer, so
                // it must not inherit that directive's wire speed.
                self.server_moveto_drive = None;
            }
            QueuedDriveCommand::Transient(intent) => {
                // One-shot local motion — a fresh `DoMotion` (:317325).
                self.last_move_was_autonomous = true;
                self.pending_take_control = true;
                self.pending_transient_motion = Some(intent);
            }
            QueuedDriveCommand::ArriveAtPose { pose } => {
                self.pending_arrival_pose = Some(pose);
                self.active_drive = None;
            }
            QueuedDriveCommand::SnapFacing { heading } => {
                self.pending_snap_facing = Some(heading);
            }
            QueuedDriveCommand::Stop => {
                // Local stop — retail `StopMotion`/`StopCompletely`
                // raise the latch too (acclient.c:317364).
                self.last_move_was_autonomous = true;
                self.pending_take_control = true;
                self.pending_arrival_pose = None;
                self.pending_snap_facing = None;
                self.active_drive = None;
                // A14-I2 — an explicit Stop also cancels any S10
                // pursuit (retail StopCompletely runs through
                // cancel_moveto, acclient.c:343611). No manual restore
                // — the caller asked for an all-stop.
                self.last_manual_drive = None;
                self.pending_pursuit_commands
                    .push(PendingPursuitCommand::Cancel {
                        restore_manual: false,
                    });
            }
            QueuedDriveCommand::Pursue {
                target,
                object_radius,
                object_height,
                run,
            } => {
                self.pending_pursuit_commands
                    .push(PendingPursuitCommand::Pursue {
                        target,
                        object_radius,
                        object_height,
                        run,
                    });
            }
            QueuedDriveCommand::PursuitTurnToObject { target } => {
                self.pending_pursuit_commands
                    .push(PendingPursuitCommand::TurnToObject { target });
            }
            QueuedDriveCommand::PursuitTurnToHeading { heading } => {
                self.pending_pursuit_commands
                    .push(PendingPursuitCommand::TurnToHeading {
                        heading_rad: heading,
                    });
            }
            QueuedDriveCommand::MoveToPosition {
                cell_id,
                position,
                run,
            } => {
                self.pending_pursuit_commands
                    .push(PendingPursuitCommand::MoveToPosition {
                        cell_id,
                        position,
                        run,
                    });
            }
            QueuedDriveCommand::CancelPursuit => {
                self.pending_pursuit_commands
                    .push(PendingPursuitCommand::Cancel {
                        restore_manual: true,
                    });
            }
            QueuedDriveCommand::KeyEdge { .. }
            | QueuedDriveCommand::MaybeStopCompletely
            | QueuedDriveCommand::PlayerTeleported => {
                // Extracted by the tick's drain loop BEFORE this dispatch
                // (the interpreter lane needs world access); unreachable
                // here.
                debug_assert!(false, "interpreter-lane command reached ingest_drive_command");
            }
        }
    }

    fn expire_active_drive(&mut self, now: Instant) {
        if self
            .active_drive
            .is_some_and(|active| matches!(active.intent, ActiveDriveIntent::Autonomous(_)))
        {
            self.active_drive = None;
        }

        let Some(active) = self.active_drive else {
            return;
        };

        if active.until.is_some_and(|until| now >= until) {
            log::info!(
                "movement: expiring active drive {:?} at tick {:?}",
                active.intent,
                now,
            );
            self.active_drive = None;
        }
    }

    fn autonomous_wire_motion_state(
        world: &WorldState,
        intent: AutonomousDriveIntent,
    ) -> Option<MotionState> {
        let current_heading = world
            .local_player_runtime_pose()
            .unwrap_or_default()
            .rotation
            .to_heading();
        let planar_delta = Vector3::new(
            intent.desired_world_delta.x,
            intent.desired_world_delta.y,
            0.0,
        );
        // Wave 2 Phase 2.2 (2026-05-26): autonomous drives still emit pure
        // forward locomotion — the autonomous pathfinder consumes
        // `desired_world_delta` as a single vector and only needs to
        // signal "moving forward" vs "turning in place" to observers.
        // The diagonal-composition gain applies to manual input only; if
        // an autonomous routine later needs strafe semantics it can
        // populate `state.sidestep` directly.
        let forward = (planar_delta.length_squared() > 1e-6).then_some(ForwardLocomotion::Forward);
        let desired_heading = intent.desired_heading.map(normalize_heading).or_else(|| {
            (planar_delta.length_squared() > 1e-6)
                .then(|| Vector3::zero().heading_to(&planar_delta))
        });
        let turning = if forward.is_some() {
            None
        } else {
            desired_heading.and_then(|desired_heading| {
                let delta = signed_heading_delta(current_heading, desired_heading);
                if delta.abs() <= 1e-4 {
                    None
                } else if delta > 0.0 {
                    Some(Turn::Right)
                } else {
                    Some(Turn::Left)
                }
            })
        };

        if forward.is_none() && turning.is_none() {
            return None;
        }

        // The shared solver owns local realization, but ACE still needs a
        // MoveToState edge so observers receive motion-state broadcasts.
        Some(MotionState {
            gait: intent.gait,
            forward,
            sidestep: None,
            turning,
            turn_speed: None,
        })
    }

    pub(crate) async fn tick(
        &mut self,
        now: Instant,
        world: &mut WorldState,
        session: &mut dyn ActionSink,
    ) -> Result<Vec<WorldEvent>> {
        // Arrival placement — at the TICK top, not only the manual-drive
        // slice: the unified tick spine (`tick_spine.rs`) deliberately skips
        // the handle's local-pose pre-integration (`note_unified_tick`), so a
        // hook placed only in `advance_local_pose_for_manual_drive_slice`
        // never runs on the spine path. `MovementSystem::tick` is the one
        // entry BOTH paths share. Idempotent (the latch self-clears).
        self.consume_pending_arrival_placement(world);
        // Belt-and-braces watchdog (2026-07-21) — runs every tick, same
        // spine both paths share (see the comment above). Idempotent aside
        // from the timestamp/timer bookkeeping; a no-op once the cell reads
        // healthy.
        self.reconcile_stale_null_cell(world, now);
        self.reconcile_server_controlled_projection(world, now);
        self.expire_cast_move_lock(now);

        // Stamina exhaustion tracking: report exhaustion when stamina reaches 0
        let stamina_current = world
            .player
            .vitals
            .get(&holtburger_common::stats::VitalType::Stamina)
            .map(|v| v.current)
            .unwrap_or(u32::MAX);
        let is_exhausted = stamina_current == 0;
        if is_exhausted && !self.was_exhausted {
            self.was_exhausted = true;
            let guid = world.player.guid;
            let inq_run_rate = world.player_composed_run_rate();
            if let Some(manager) = self.movement_managers.get_mut(&guid) {
                manager.report_exhaustion(self.last_move_was_autonomous, inq_run_rate);
            }
        } else if !is_exhausted && self.was_exhausted {
            self.was_exhausted = false;
        }

        // A2-P3 (2026-06-12, W3+ S9) — consume the deferred sticky
        // timeout: ACE `StickyManager.ClearTarget` also cancels the
        // MoveTo (`cancel_moveto`, StickyManager.cs:38-40); our analog
        // clears the server-controlled projection. Only set when sticky
        // was ACTUALLY active (spec S9 §5 risk row 3), and only under
        // the default-off gate.
        if USE_STICKY_MANAGER && self.sticky_timeout_pending.take() {
            self.clear_server_controlled_projection();
        }

        let had_active_manual_motion = matches!(
            self.active_drive,
            Some(ActiveDriveState {
                intent: ActiveDriveIntent::Manual(_),
                ..
            })
        );

        self.expire_active_drive(now);

        let queued = std::mem::take(&mut self.queued_drive_commands);
        if !queued.is_empty() {
            log::info!(
                "movement: ingesting {} queued drive commands at tick {:?}: {:?}",
                queued.len(),
                now,
                queued,
            );
        }
        let explicit_stop_requested = queued
            .iter()
            .any(|command| matches!(command, QueuedDriveCommand::Stop));
        // Wave-1 step 4 ownership contract (PLAN rows 1-4): when the
        // interpreter lane is on, keyboard edges arrive ONLY as KeyEdge —
        // a ManualSet in the same tick means both lanes are driving, which
        // the handover table forbids.
        debug_assert!(
            !(self.cmd_interp_enabled()
                && queued
                    .iter()
                    .any(|c| matches!(c, QueuedDriveCommand::KeyEdge { .. }))
                && queued
                    .iter()
                    .any(|c| matches!(c, QueuedDriveCommand::ManualSet(_)))),
            "cmdInterp handover violation: KeyEdge and ManualSet in one tick (both lanes driving)"
        );
        let local_guid = world.player.guid;
        // F3 — retail's world-entry attach (SetSmartBox → Enable). Runs
        // BEFORE ingestion so a first key edge in this same tick already
        // finds an enabled interpreter.
        self.attach_command_interpreter_at_world_entry(now, world);
        // streaming-teleport-2: the teleport hook runs AFTER this tick's
        // ingestion and its TakeControl consume (the interpreter op asserts
        // the FU5 bit is clear), still before the pursuit apply and the send
        // flush below.
        let mut teleport_hook = false;
        for command in queued {
            match command {
                // Interpreter lane — needs world access (TakeControl's
                // leash drop), so it ingests here rather than in
                // ingest_drive_command.
                QueuedDriveCommand::KeyEdge { action, down } => {
                    self.ingest_interp_op(InterpOp::KeyEdge { action, down }, now, world);
                }
                QueuedDriveCommand::MaybeStopCompletely => {
                    self.ingest_interp_op(InterpOp::MaybeStopCompletely, now, world);
                }
                QueuedDriveCommand::PlayerTeleported => teleport_hook = true,
                command => self.ingest_drive_command(command, now, local_guid),
            }
        }
        self.consume_pending_take_control(world);
        if teleport_hook {
            self.apply_player_teleported(now, world);
        }

        // Wave-1 step 5 — the retail per-frame UseTime pump (FU-A
        // reclaim of held/queued input under a pure server control
        // grab). Runs after edge ingestion (fresh edges first, retail
        // message-pump order) and before the send flush so anything it
        // queues flushes this same tick.
        self.pump_cmd_interp_use_time(now, world);

        // Wave-1 step 5 (row 9) — flush the interpreter lane's queued
        // MoveToState pulses, in dispatch order. State source: the M1
        // converter over `RawState::from_motion_state(drive)` — the
        // handoff's option (b) bridge (byte-equivalent to the legacy
        // builder for the keyboard alphabet by the M1 parity property;
        // wire ≡ pose by construction because the composed drive is the
        // ONE state truth). Option (a) — the live minterp raw_state
        // driven through the apply_motion lattice (SC-17's
        // inq_raw_motion_state) — is the retail-faithful endpoint,
        // deferred to the post-flip cleanup wave so the A/B validates a
        // single state carrier. `note_server_motion_sent` stamps the
        // same bookkeeping the legacy sender uses, so the edge-detector
        // below sees an unchanged intent and stays silent for
        // key-driven edges; non-key drive changes (FU-A use_time
        // reclaims, script ManualSets) still ride the detector — same
        // send the legacy FU5 revival produces.
        let interp_sends = std::mem::take(&mut self.pending_cmd_interp_sends);
        for item in interp_sends {
            let metadata = MovementPacketMetadata::default();
            let mut raw_state = super::raw_state::RawState::from_motion_state(item.drive);
            if let Some(substate) = item.substate {
                raw_state.forward_command = Some(super::raw_state::RawForwardCommand::Substate(substate));
            }
            raw_state.actions = item.actions;
            let raw = build_raw_state_raw_motion_state(
                world,
                &raw_state,
                metadata.motion_style,
            );
            let data = build_move_to_state(world, raw, metadata);
            session
                .send_action(GameAction::MoveToState(Box::new(data)))
                .await?;
            self.motion_state_pulses_sent = self.motion_state_pulses_sent.wrapping_add(1);
            self.note_server_motion_sent(server_motion_intent(item.drive, metadata.motion_style));
            self.note_movement_event_sent(now, world);
        }
        // Combat requests queued behind the MaybeStopCompletely above —
        // sent only now, after the stop's MoveToState is on the wire.
        for action in std::mem::take(&mut self.pending_post_stop_actions) {
            session.send_action(action).await?;
        }

        // Wave-1 step 5 (row 8) — flush a queued interpreter-lane jump
        // release through the ONE release pipeline (gates → vz/stamina
        // → begin_jump → pack → send). Outcome handling mirrors the
        // legacy recv arm: refusals log (step-5.5 surfaces them as the
        // kind-56 toast); send failures propagate as tick errors.
        if std::mem::take(&mut self.pending_cmd_interp_jump_release) {
            match self.execute_jump_release(now, world, session).await? {
                JumpOutcome::NotCharging => {}
                JumpOutcome::Refused(refusal) => {
                    // Retail release-time scroll text — the same
                    // kind-56 toast the legacy release arm pushes.
                    self.cmd_interp_events
                        .push(CmdInterpEvent::JumpRefused(refusal as u32));
                }
                JumpOutcome::Jumped {
                    vz,
                    jump_skill,
                    burden,
                    ..
                } => {
                    log::info!(
                        "cmdInterp: [jump] skill={jump_skill} burden={burden:.2} → vz={vz:.2} m/s"
                    );
                }
            }
        }

        // A4-Q1 (2026-06-11): per-frame completion pump for the retail
        // `MotionTableManager` queue, run AFTER drive ingestion —
        // mirroring retail's synchronous `CheckForCompletedMotions`
        // after every `CMotionInterp::PerformMovement` arm
        // (`acclient.c:344684-344704`; ACE `MotionTableManager.cs:160`)
        // plus the per-frame `UseTime` poll (BN pseudo-C
        // `acclient_2013.bndb_pseudo_c.txt:290845-290850`), so a no-anim
        // motion completes inside the same tick it was issued. A3-D2
        // (2026-06-12): `MotionDone` events now route into the local
        // `CMotionInterp` consumer (`motion_interp.motion_done`,
        // `acclient.c:317097` → `:339349` → `:343641-343676`) — the
        // pending-motions pop + one-shot RemoveAction drain. A2-P3
        // (W3+ S9): a fired unstick hook now bubbles to the sticky
        // owner (`scene.unstick_local_player`, gated USE_STICKY_MANAGER;
        // the queue still only fills via the Stage-2 ?interpRig=
        // enqueue arms).
        // Renderer-side events (RemoveLinkAnimations) stay with A4-Q2.
        // [`USE_MOTION_TABLE_QUEUE`] ships ON; `?mtQueue=off` leaves the queue
        // inert and current paths untouched.
        if USE_MOTION_TABLE_QUEUE {
            self.motion_table_manager.use_time(Some(now));
            for event in self.motion_table_manager.drain_events() {
                if let MotionTableEvent::MotionDone { success, .. } = event {
                    // A2-P3 (2026-06-12, W3+ S9): the unstick hook now
                    // bubbles to the sticky owner — the one-shot
                    // RemoveAction pop demanding unstick
                    // (acclient.c:343641-343676, unstick at :343659)
                    // clears the local player's sticky target. Closes
                    // the documented A3-D2 no-op.
                    let unstick = self.local_motion_interp.motion_done(success);
                    if unstick && USE_STICKY_MANAGER {
                        world.scene.unstick_local_player();
                    }
                }
            }
        }

        // Post-flip wave (2026-07-03) — the per-entity registry pump:
        // retail runs `MotionTableManager::UseTime` for EVERY object
        // EVERY frame (`CPhysicsObj::update_object_internal` →
        // `CPartArray::HandleMovement`, acclient.c:322882 →
        // :325106-325112); ours ran only on new packs / active MoveTo,
        // so the wire-stomp gesture nodes the retail
        // `move_to_interpreted_state` body now enqueues would never see
        // the completion-clock shim (`motion_table_manager.rs` module
        // doc) between packs. Local unstick bubbles exactly like the
        // system-level pump above; remote unstick requests are dropped
        // (spec §7 OQ-3 fallback — remote sticky is the F3-4 JS pin).
        {
            let local_guid = world.player.guid;
            let mut local_unstick = false;
            for (guid, manager) in self.movement_managers.iter_mut() {
                let unstick = manager.pump_completions(now);
                if unstick && *guid == local_guid {
                    local_unstick = true;
                }
            }
            if local_unstick && USE_STICKY_MANAGER {
                world.scene.unstick_local_player();
            }
        }
        // OpenAC comparison 2026-10-04 (remote motion D5): step every
        // remote MoveTo directive (see `drive_remote_movetos`).
        drive_remote_movetos(&mut self.movement_managers, world, now);

        if self.suppress_frontend_autonomous_once
            && matches!(
                self.active_drive,
                Some(ActiveDriveState {
                    intent: ActiveDriveIntent::Autonomous(_),
                    ..
                })
            )
        {
            log::info!(
                "movement: suppressing frontend autonomous wire motion during server-controlled movement"
            );
            self.active_drive = None;
        }
        self.suppress_frontend_autonomous_once = false;

        // A3-D3 driver (M4) — the MoveToManager per-frame pump, LOCAL
        // player only, gated default-off. Runs AFTER drive ingestion +
        // the A4-Q1 pump (the retail UseTime cadence) and BEFORE the
        // active-drive execution so a steering re-supply lands this
        // same tick through the EXISTING autonomous-drive lane
        // (`execute_autonomous_drive_intent` — zero new send sites,
        // the A13 boundary; expiry per tick matches the re-supply).
        // A14-I2 (W3+ S10, `?wasmPursuit=on`) — apply queued pursuit /
        // turn-to entries through the `MovementManager` facade BEFORE
        // the driver pump (the `MoveToManager::PerformMovement` analog,
        // acclient.c:346123-346145). Without the driver const the
        // entries fast-fail 0x36 (compose rule, url-flags.md): the
        // input lane needs `USE_MOVETO_DRIVER` to steer.
        let pursuit_stop_requested =
            self.apply_pending_pursuit_commands_inner(world, USE_MOVETO_DRIVER);

        let moveto_stop_requested = (if USE_MOVETO_DRIVER {
            self.drive_local_moveto(now, world)
        } else {
            false
        }) || pursuit_stop_requested;

        let mut events = Vec::new();
        if let Some(pose) = self.pending_arrival_pose.take() {
            events.extend(
                self.execute_arrival_pose(
                    now,
                    pose,
                    world,
                    session,
                    MovementPacketMetadata::default(),
                )
                .await?,
            );
        }
        if let Some(heading) = self.pending_snap_facing.take() {
            events.extend(
                self.execute_snap_facing(
                    now,
                    heading,
                    world,
                    session,
                    MovementPacketMetadata::default(),
                )
                .await?,
            );
        }

        let transient_sent = if let Some(intent) = self.pending_transient_motion.take() {
            self.execute_transient_motion_at(intent, world, session, now)
                .await?;
            true
        } else {
            false
        };

        if !transient_sent {
            match self.active_drive.map(|active| active.intent) {
                Some(ActiveDriveIntent::Manual(state)) => events.extend(
                    self.execute_motion_state_at(state, world, session, now)
                        .await?,
                ),
                Some(ActiveDriveIntent::Autonomous(intent)) => events.extend(
                    self.execute_autonomous_drive_intent(intent, world, session, now)
                        .await?,
                ),
                None if had_active_manual_motion
                    || explicit_stop_requested
                    || moveto_stop_requested =>
                {
                    // A3-D3 driver: arrival/cancel rides the EXISTING
                    // stop edge (`execute_stop_at` — ACE must see the
                    // stop; no hand-rolled sender, spec M4.2).
                    events.extend(
                        self.execute_stop_at(
                            now,
                            world,
                            session,
                            MovementPacketMetadata::default(),
                            had_active_manual_motion
                                || explicit_stop_requested
                                || moveto_stop_requested,
                        )
                        .await?,
                    );
                }
                None => {}
            }
        }
        // The rig mirror of this tick's autonomous drive — the same motion
        // the wire carries to observers (`autonomous_wire_motion_state`).
        self.local_rig_autonomous_motion = match self.active_drive.map(|active| active.intent) {
            Some(ActiveDriveIntent::Autonomous(intent)) if !transient_sent => {
                Self::autonomous_wire_motion_state(world, intent)
            }
            _ => None,
        };

        // R1 outbound-3 — a newer FORCE_POSITION stamp earns one immediate
        // AP at the snapped pose (retail `HandleReceivedPosition`); runs
        // before the heartbeat so the heartbeat then sees an in-window,
        // just-stamped baseline.
        if self.retail_position_event_gate_enabled() {
            self.maybe_ack_force_position(now, world, session).await?;
        }

        let _ = self
            .maybe_send_autonomous_position_heartbeat(
                now,
                world,
                session,
                MovementPacketMetadata::default(),
            )
            .await?;

        Ok(events)
    }

    /// A14-I2 (W3+ S10) — apply the tick's queued pursuit commands
    /// through the `MovementManager` facade: the
    /// `MoveToManager::PerformMovement` analog for the input lane
    /// (acclient.c:346123-346145 — preamble `CancelMoveTo(0x36)` rides
    /// `MovementManager::perform_movement`). Returns `true` when a
    /// cancel left no replacement steering and owes the stop edge.
    ///
    /// `driver_enabled` carries [`USE_MOVETO_DRIVER`] (the `_ungated`
    /// house test seam passes `true`): without the driver the entries
    /// install-then-fast-fail 0x36 so the JS monitor cancels promptly
    /// instead of spinning to its wall-clock timeout (compose rule —
    /// `?wasmPursuit` requires a `USE_MOVETO_DRIVER` build to steer;
    /// documented in url-flags.md).
    fn apply_pending_pursuit_commands_inner(
        &mut self,
        world: &mut WorldState,
        driver_enabled: bool,
    ) -> bool {
        use holtburger_protocol::messages::movement::messages::motion::Origin;

        if self.pending_pursuit_commands.is_empty() {
            return false;
        }
        let commands = std::mem::take(&mut self.pending_pursuit_commands);
        let guid = world.player.guid;
        if guid == Guid::NULL {
            return false;
        }
        let on_contact = !world.player.is_airborne;
        let mut stop_requested = false;
        for command in commands {
            let mut effects = MotionSideEffects::default();
            match command {
                PendingPursuitCommand::Cancel { .. } | PendingPursuitCommand::Teleported => {
                    let (restore_manual, cancel_error) = match command {
                        PendingPursuitCommand::Cancel { restore_manual } => {
                            (restore_manual, WE_ACTION_CANCELLED)
                        }
                        _ => (false, WE_I_TELEPORTED),
                    };
                    // 2026-10-07 — the JS `cancelPursuit` export
                    // (`restore_manual`) ends only a pursuit the JS
                    // installed (S10 lane: `local_pursuit_engaged` with no
                    // server drive). A SERVER-commanded TurnTo/MoveTo
                    // (wire `unpack_movement` cases 6-9, or the F2
                    // ServerMoveTo) shares the same local MoveToManager, and
                    // picking.js calls `cancelPursuit` on every canvas click
                    // — so re-clicking the target while ACE turned the player
                    // toward it (missile `Rotate`, `TurnTo_Magic`) cancelled
                    // the turn. Retail: a selection click sends and cancels
                    // nothing (`sr_Select`, acclient.c:275684); only raw
                    // movement input cancels a MoveTo (the ManualSet /
                    // interpreter arms here, acclient.c:339240).
                    if restore_manual
                        && !(self.local_pursuit_engaged && self.server_moveto_drive.is_none())
                    {
                        continue;
                    }
                    let Some(manager) = self.movement_managers.get_mut(&guid) else {
                        continue;
                    };
                    let was_active = manager.is_moveto_active();
                    let out = manager.cancel_moveto_with_effects(cancel_error, on_contact, &mut effects);
                    self.local_pursuit_engaged = false;
                    // F2 — the wire speed resolution dies with the
                    // directive it was installed for.
                    self.server_moveto_drive = None;
                    if was_active {
                        if restore_manual {
                            stop_requested |=
                                self.finish_pursuit_with_manual_restore(out.stop_completely);
                        } else {
                            stop_requested |= out.stop_completely;
                        }
                    }
                }
                entry => {
                    // A14-I2 arbitration: installing a pursuit takes the
                    // wire over from a HELD manual drive (it stays
                    // recorded in `last_manual_drive` for the
                    // pursuit-end restore). A non-idle ManualSet that
                    // arrived the SAME tick wins instead (retail raw
                    // input cancels MoveTo, acclient.c:339240) — the
                    // gated shim consumes `manual_moveto_cancel_pending`
                    // right after this and cancels the fresh install.
                    if driver_enabled
                        && !self.manual_moveto_cancel_pending
                        && matches!(
                            self.active_drive,
                            Some(ActiveDriveState {
                                intent: ActiveDriveIntent::Manual(_),
                                ..
                            })
                        )
                    {
                        self.active_drive = None;
                    }
                    // Target origin: resolved entity pose when known;
                    // `target_exists` stays TRUE either way — a missing
                    // target deliberately resolves through the driver's
                    // per-tick lookup → `cancel_moveto(0x37)` next frame
                    // (acclient.c:346086; the spec-C "let the wasm side
                    // fail it" path), never the case-6 LABEL_15
                    // walk-to-stale-origin fallback.
                    let target_guid = match entry {
                        PendingPursuitCommand::Pursue { target, .. }
                        | PendingPursuitCommand::TurnToObject { target } => Some(target),
                        _ => None,
                    };
                    // F2 — a server MoveTo carries its OWN wire speed
                    // resolution; every other entry uses the lane's
                    // landed policy, so the slot is cleared for them.
                    self.server_moveto_drive = match entry {
                        PendingPursuitCommand::ServerMoveTo { drive, .. } => Some(drive),
                        _ => None,
                    };
                    let origin = target_guid
                        .and_then(|t| world.entities.get(t))
                        .map(|entity| Origin {
                            cell_id: entity.position.landblock_id,
                            position: entity.position.coords,
                        })
                        .unwrap_or(Origin {
                            cell_id: Guid(0),
                            position: holtburger_common::math::Vector3::new(0.0, 0.0, 0.0),
                        });
                    let mvs = match entry {
                        PendingPursuitCommand::Pursue {
                            target,
                            object_radius,
                            object_height,
                            run,
                        } => {
                            let mut params = MovementParameters::default();
                            if run {
                                // ForceRun (`bitfield |= 0x10` →
                                // hold_key Run in get_command,
                                // acclient.c:346213-346215) — today's
                                // `run=true` charge behavior exactly.
                                params.bitfield |= 0x10;
                            }
                            MovementStruct::MoveToObject {
                                target,
                                target_exists: true,
                                origin,
                                object_radius,
                                object_height,
                                params,
                            }
                        }
                        PendingPursuitCommand::TurnToObject { target } => {
                            MovementStruct::TurnToObject {
                                target,
                                target_exists: true,
                                params: MovementParameters::default(),
                            }
                        }
                        PendingPursuitCommand::TurnToHeading { heading_rad } => {
                            let mut params = MovementParameters::default();
                            // POSE radians → the retail heading
                            // MovementParameters carry (the compass, as the
                            // wire's; NPC-facing fix 2026-10-11 — the driver
                            // converts it back at its node boundary, so this
                            // turn is unchanged), [0, 360).
                            params.desired_heading =
                                holtburger_common::math::wire_heading_deg_from_pose(
                                    heading_rad.to_degrees(),
                                );
                            MovementStruct::TurnToHeading { params }
                        }
                        PendingPursuitCommand::MoveToPosition {
                            cell_id,
                            position,
                            run,
                        } => {
                            // rynth Phase-1 — retail case 7
                            // (acclient.c:346133-346135). Origin comes
                            // from the command itself, not the entity
                            // lookup above.
                            let mut params = MovementParameters::default();
                            if run {
                                params.bitfield |= 0x10;
                            }
                            MovementStruct::MoveToPosition {
                                origin: Origin { cell_id, position },
                                params,
                            }
                        }
                        PendingPursuitCommand::ServerMoveTo {
                            target,
                            cell_id,
                            position,
                            object_radius,
                            object_height,
                            params,
                            ..
                        } => {
                            // F2 — the wire block rides VERBATIM
                            // (`MovementParameters::UnPackNet`, unpack
                            // cases 6/7): the Sticky 0x80 bit that arms
                            // the arrival handoff (acclient.c:345553),
                            // `fail_distance`, `speed`,
                            // `walk_run_threshhold` and
                            // `distance_to_object` all come from the
                            // server, not from a synthesized default.
                            let origin = Origin { cell_id, position };
                            match target {
                                Some(target) => MovementStruct::MoveToObject {
                                    target,
                                    target_exists: true,
                                    origin,
                                    object_radius,
                                    object_height,
                                    params,
                                },
                                None => MovementStruct::MoveToPosition { origin, params },
                            }
                        }
                        PendingPursuitCommand::Cancel { .. } | PendingPursuitCommand::Teleported => {
                            unreachable!("handled above")
                        }
                    };
                    let manager = self.movement_managers.entry(guid).or_default();
                    let _ = manager.perform_movement(&mvs, on_contact, None, &mut effects);
                    // Drop the preamble/stale completion latch — a
                    // replaced directive's 0x36 (or an unread prior
                    // arrival) must not read as THIS pursuit's result
                    // (S10 A.4 "latch until the next pursuit starts").
                    let _ = manager.take_moveto_completion();
                    if driver_enabled {
                        self.local_pursuit_engaged = true;
                    } else {
                        // Compose fast-fail: no driver, nothing will
                        // ever steer this directive — latch 0x36 now.
                        let _ =
                            manager.cancel_moveto_with_effects(WE_ACTION_CANCELLED, on_contact, &mut effects);
                        self.local_pursuit_engaged = false;
                    }
                }
            }
        }
        stop_requested
    }

    /// A14-I2 test seam (`_ungated` house pattern) — apply pursuit
    /// commands as if [`USE_MOVETO_DRIVER`] were on.
    #[cfg(test)]
    pub(crate) fn apply_pending_pursuit_commands_ungated(
        &mut self,
        world: &mut WorldState,
    ) -> bool {
        self.apply_pending_pursuit_commands_inner(world, true)
    }

    /// A14-I2 (S10 A.3) — THE stomp fix: when a pursuit ends (arrival,
    /// failure, or JS abort), re-install the last recorded manual
    /// drive if it is non-idle (retail parity: manual movement and
    /// MoveTo are separate channels — a held W survives a MoveTo's
    /// end, acclient.c:346123/:339240 arbitration); otherwise the
    /// caller owes the existing stop edge (`execute_stop_at` — ACE
    /// must still see the stop, DESIGN.md wire invariants). Returns
    /// the stop-edge request.
    fn finish_pursuit_with_manual_restore(&mut self, stop_completely: bool) -> bool {
        self.local_pursuit_engaged = false;
        self.moveto_stall = MoveToStallRecovery::default();
        // F2 — the wire speed resolution is scoped to the directive.
        self.server_moveto_drive = None;
        if let Some(state) = self.last_manual_drive
            && !(state.is_locomotion_idle() && state.turning.is_none())
        {
            self.active_drive = Some(ActiveDriveState::manual(state, None));
            false
        } else {
            // Drop any lingering steering intent so the post-drive
            // execution can't re-emit one frame of autonomous steer
            // toward a finished pursuit (per-tick expiry would clear
            // it next tick anyway — this is the same-tick belt).
            if matches!(
                self.active_drive,
                Some(ActiveDriveState {
                    intent: ActiveDriveIntent::Autonomous(_),
                    ..
                })
            ) {
                self.active_drive = None;
            }
            stop_completely
        }
    }

    /// A3-D3 driver (M4.1/M4.2) — one MoveTo driver frame for the
    /// LOCAL player. Returns `true` when a stop edge is owed this tick
    /// (arrival / cancel with no replacement steering). Only reachable
    /// under [`USE_MOVETO_DRIVER`].
    ///
    /// View sources (spec M4.1):
    /// - contact: `!world.player.is_airborne` — the same bit the wire
    ///   `last_contact` byte reads (`on_contact` site below; spec §7
    ///   Q3 fallback, retail `transient_state & 1` acclient.c:346024);
    /// - pose: `local_player_runtime_pose` (the autonomous lane's own
    ///   pose source);
    /// - target pose: per-tick entity lookup (the client-side
    ///   `HandleUpdateTarget` cadence); target gone →
    ///   `cancel_moveto(0x37)` (acclient.c:346086);
    /// - dims: `PLAYER_CAPSULE_RADIUS`/`PLAYER_CAPSULE_HEIGHT`
    ///   (cylinder-metric self half, acclient.c:344877-344878);
    /// - `motions_pending`: the registry manager's own lattice;
    /// - `is_interpolating`: the local body's position-manager queue
    ///   (A2 lane).
    fn drive_local_moveto(&mut self, now: Instant, world: &mut WorldState) -> bool {
        let guid = world.player.guid;
        if guid == Guid::NULL {
            return false;
        }
        // MoveTo refactor phase D: retail has ONE interp per object, so a
        // node's HoldKey_Invalid resolves against the player's real hold key
        // (`adjust_motion`, acclient.c:343795-343799 — Run unless Shift is
        // held); the registry interp the MoveTo drives the body with gets it.
        let hold_key = (self.local_moveto_motion_enabled() && !self.local_pursuit_engaged).then(|| {
            match self.current_hold_gait() {
                crate::client::movement_types::Gait::Run => super::raw_state::HoldKey::Run,
                crate::client::movement_types::Gait::Walk => super::raw_state::HoldKey::NoKey,
            }
        });
        let manual_cancel = std::mem::take(&mut self.manual_moveto_cancel_pending);
        // Cast-movement fix 2 — read before the manager borrow below.
        let retail_moveto_cancel = self.retail_moveto_cancel_enabled();
        let Some(manager) = self.movement_managers.get_mut(&guid) else {
            self.local_pursuit_engaged = false;
            self.moveto_stall = MoveToStallRecovery::default();
            self.server_moveto_drive = None;
            self.local_voyeur = None;
            return false;
        };
        if !manager.is_moveto_active() {
            self.local_pursuit_engaged = false;
            self.moveto_stall = MoveToStallRecovery::default();
            self.server_moveto_drive = None;
            self.local_voyeur = None;
            return false;
        }
        let on_contact = !world.player.is_airborne;
        let mut effects = MotionSideEffects::default();

        // M4.5 manual-cancel parity: a non-idle ManualSet ingested this
        // tick wins over the driver — the manual lane owns the wire; no
        // stop edge here. A HELD non-idle manual drive also won before
        // cast-movement fix 2; retail cancels only on a fresh press
        // ([`USE_RETAIL_MOVETO_CANCEL`]), so with the fix a held key lets
        // the server's MoveTo/TurnTo run and comes back when it ends.
        let manual_active = !retail_moveto_cancel
            && matches!(
                self.active_drive.map(|active| active.intent),
                Some(ActiveDriveIntent::Manual(state))
                    if !(state.is_locomotion_idle() && state.turning.is_none())
            );
        if manual_cancel || manual_active {
            let _ = manager.cancel_moveto_with_effects(WE_ACTION_CANCELLED, on_contact, &mut effects);
            self.local_pursuit_engaged = false;
            self.moveto_stall = MoveToStallRecovery::default();
            self.server_moveto_drive = None;
            self.local_voyeur = None;
            return false;
        }

        let Some(self_pos) = world.local_player_runtime_pose() else {
            return false;
        };

        // Per-tick target refresh — the HandleUpdateTarget cadence;
        // a despawned target cancels 0x37 (acclient.c:346086) and owes
        // the stop edge.
        let mut live_target_pos = None;
        let target_pos = match manager.moveto_directive_target() {
            Some(target) => match world.entities.get(target) {
                Some(entity) if world.scene.target_voyeur_enabled() => {
                    // MoveTo refactor phase G: the target's client-side body
                    // (what retail's TargetManager reads) through the voyeur
                    // — a predicted report at most every 0.5 s, only past
                    // 0.5 m (`motion::target_voyeur`).
                    let live = world.scene.remote_target_pose(target).unwrap_or(entity.position);
                    live_target_pos = Some(live);
                    let velocity = world.scene.realized_velocity(target);
                    let voyeur = self.local_voyeur.get_or_insert_with(|| {
                        holtburger_world::motion::target_voyeur::TargetVoyeur::new(target)
                    });
                    if voyeur.target() != target {
                        *voyeur = holtburger_world::motion::target_voyeur::TargetVoyeur::new(target);
                    }
                    let _ = voyeur.poll(now, live, velocity);
                    voyeur.reported()
                }
                Some(entity) => Some(entity.position),
                None => {
                    self.local_voyeur = None;
                    let out = manager.cancel_moveto_with_effects(0x37, on_contact, &mut effects);
                    // A14-I2 (S10 A.3) — target loss ends the pursuit:
                    // restore a held manual drive, else owe the stop.
                    return self.finish_pursuit_with_manual_restore(out.stop_completely);
                }
            },
            None => {
                self.local_voyeur = None;
                None
            }
        };

        let view = MoveToView {
            on_walkable_contact: on_contact,
            self_pos,
            // COMBAT-RADII (2026-07-28): retail's `GetCurrentDistance`
            // feeds `CPhysicsObj::GetRadius`/`GetHeight` — i.e. the
            // CPartArray dims (`setup->radius/height * scale.z`,
            // acclient.c:344877-344878 → :325382-325391) — into
            // `Position::cylinder_distance`. Setup `0x0200_0001` ships
            // `.radius = 0.6788225`, `.height = 1.835`; the hand-tuned
            // 0.4/1.8 capsule (whose own doc mis-claims those ARE the
            // Setup values) under-shoots the arrival distance by ~28 cm.
            // `?combatRadii=off` keeps the pre-fix capsule pair.
            self_radius: if world.scene.combat_radii_enabled() {
                holtburger_world::spatial::transition::PLAYER_PART_RADIUS
            } else {
                PLAYER_CAPSULE_RADIUS
            },
            self_height: if world.scene.combat_radii_enabled() {
                holtburger_world::spatial::transition::PLAYER_PART_HEIGHT
            } else {
                PLAYER_CAPSULE_HEIGHT
            },
            target_pos,
            motions_pending: manager.moveto_motions_pending(),
            is_interpolating: world.scene.local_player_is_interpolating(),
            now,
        };
        if let Some(hold_key) = hold_key {
            manager.minterp().raw_state.current_holdkey = hold_key;
        }
        let out = manager.use_time_moveto(&view, &mut effects);
        // MoveTo refactor phase G: `HandleMoveToPosition`'s tail — lead the
        // target by the player's time to get there (acclient.c:345695-345707).
        if let (Some(voyeur), Some(live)) = (self.local_voyeur.as_mut(), live_target_pos) {
            let own_speed = world.scene.realized_velocity(guid).length();
            voyeur.tune_quantum(self_pos.distance_to(&live), own_speed);
        }
        // A14-I2 — directive ended THIS frame (arrival Some(0) or a
        // driver-side failure latch): the restore arbitration below
        // keys off this, NOT off `out.completion` (which mirrors a
        // possibly-stale unread latch).
        let pursuit_ended = !manager.is_moveto_active();

        // Output translation (spec M4.2) — every edge rides an EXISTING
        // path; the driver never writes a position and never sends.
        if let Some(heading_rad) = out.set_heading {
            // Retail snaps exactly at turn arrival (acclient.c:345746)
            // — the existing snap path (`execute_snap_facing`).
            self.pending_snap_facing = Some(heading_rad);
        }
        if let Some((target, radius, _height)) = out.stick_to {
            // Sticky-bit arrival → the S9 sticky owner. OQ2 fallback:
            // landed `stick_to(target, target_radius)` takes radius
            // only (position_manager.rs) — the retail height param
            // (acclient.c:345565) is DROPPED here; extending the S9
            // signature is S9's call (spec §7 Q2).
            //
            // COMBAT-RADII (2026-07-28): prefer the world-resolved
            // `CPartArray::GetRadius` over the directive's stored
            // `sought_object_radius`. Retail's two values are the same
            // number (both `CPartArray::GetRadius` on the same object),
            // but on OUR local-pursuit lane `object_radius` can be a
            // JS-supplied CHARGE STOP RANGE (`pursueEntity(guid, range,
            // reach, run)`), which must never become the standoff.
            // `combat_sticky_radius` returns 0.0 with the flag off ⇒
            // byte-identical fallback to the directive value.
            if USE_STICKY_MANAGER {
                let resolved = world.combat_sticky_radius(target);
                let radius = if resolved > 0.0 { resolved } else { radius };
                world.scene.stick_local_player_to(target, radius);
            }
        }
        match out.steer {
            // The local lane realizes its own drive (autonomous intent);
            // the R3 remote-only steer fields (backwards/aux/speed) are
            // not consumed here — behaviour unchanged.
            Some(MoveToSteer::Walk {
                target, away, run, ..
            }) => {
                let to_target = target.global_coords() - self_pos.global_coords();
                let planar = Vector3::new(to_target.x, to_target.y, 0.0);
                if planar.length_squared() > 1e-6 {
                    // (2026-07-20) Driver-level stall recovery (BOT-ONLY,
                    // see stall_recovery.rs) — perturb the direct bearing
                    // off-axis when the steer has realized near-zero
                    // displacement for several ticks running, so
                    // slide_sphere sees a non-orthogonal input component
                    // and can shear the mover off a blocking plane instead
                    // of wedging forever. `0.0` = ordinary direct steering
                    // (the overwhelmingly common case).
                    let recovery_offset = self.moveto_stall.poll(self_pos, target, now);
                    let mut heading = Vector3::zero().heading_to(&planar);
                    let mut direction = planar.normalize();
                    if recovery_offset != 0.0 {
                        heading = normalize_heading(heading + recovery_offset);
                        direction = direction_for_heading_rad(heading);
                    }
                    // Unit-forward toward the target (spec M4.2);
                    // negated when moving away — the away walk faces
                    // away from the target (the 180° desired-heading
                    // table, acclient.c:346224-346239). Realized speed
                    // is the lane/integrator's policy (spec §7 Q4
                    // spirit) — eye-test item.
                    let (delta, desired_heading) = if away {
                        (
                            direction * -1.0,
                            normalize_heading(heading + std::f32::consts::PI),
                        )
                    } else {
                        (direction, heading)
                    };
                    self.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
                        desired_world_delta: delta,
                        desired_heading: Some(desired_heading),
                        target_hint: (!away).then_some(target),
                        gait: if run {
                            crate::client::movement_types::Gait::Run
                        } else {
                            crate::client::movement_types::Gait::Walk
                        },
                        force_grounded: false,
                    }));
                }
                false
            }
            Some(MoveToSteer::Turn {
                heading_deg, hold_key, ..
            }) => {
                // Turn-in-place: zero delta + desired heading (the
                // lane's turning realization). The gait picks the turn
                // omega in `current_local_drive_control` (base TurnRight
                // omega, ×RUN_TURN_FACTOR under Run).
                //
                // 2026-10-07: this was a hard-coded Walk, so every server
                // TurnTo (ACE `Rotate` before a missile shot / cast,
                // `TurnTo_Magic`) turned the local player at 2/3 of retail's
                // rate. ACE sizes its wait to the RUN rate
                // (`Player.GetRotateDelay` = base / RunFactor 1.5,
                // Player_Location.cs) and its next motion's unpack preamble
                // cancels the turn (`unpack_movement` → `cancel_moveto`,
                // acclient.c:339517), so the rig stopped a third of the way
                // short of the target — and ACE's cast angle check then
                // re-turned. Retail resolves the turn's hold key the way
                // `turn_gait_for_hold_key` does.
                self.active_drive = Some(ActiveDriveState::autonomous(AutonomousDriveIntent {
                    desired_world_delta: Vector3::zero(),
                    desired_heading: Some(normalize_heading(heading_deg.to_radians())),
                    target_hint: None,
                    gait: self.turn_gait_for_hold_key(hold_key),
                    force_grounded: false,
                }));
                false
            }
            None => {
                if pursuit_ended {
                    // A14-I2 (S10 A.3) — THE stomp fix: a held W
                    // survives the pursuit's end (restore), else the
                    // arrival/cancel stop edge rides as landed.
                    self.finish_pursuit_with_manual_restore(out.stop_completely)
                } else {
                    out.stop_completely
                }
            }
        }
    }

    /// A3-D3 consumer surface (M4.4 / S10 A.3) — the local player's
    /// MoveTo activity, read from the registry manager.
    pub(crate) fn moveto_is_active(&self, guid: Guid) -> bool {
        self.movement_managers
            .get(&guid)
            .is_some_and(|manager| manager.is_moveto_active())
    }

    /// A3-D3 consumer surface (M4.4 / S10 A.4) — read-clear completion
    /// latch (`Some(0)` arrival; 0x36/0x3D/0x37/0x38/8 failures).
    pub(crate) fn take_moveto_completion(&mut self, guid: Guid) -> Option<u32> {
        self.movement_managers
            .get_mut(&guid)
            .and_then(|manager| manager.take_moveto_completion())
    }

    /// A14-I2 (S10 A.4) — the poll-shaped pursuit status the wasm
    /// `pursuitStatus()` export publishes (retail is callback-shaped —
    /// `CleanUpAndCallWeenie`, acclient.c:345171 — the poll getter is
    /// the bridge-pattern analog, S10 §6.5). Encoding (low 16 bits =
    /// state, high 16 = WEENIE error on failure):
    /// - `0` idle (no pursuit, no unread completion);
    /// - `1` active;
    /// - `2` arrived (completion `Some(0)` — READ-CLEAR);
    /// - `3 | (err << 16)` failed (0x36/0x3D/0x37/0x38/8 — READ-CLEAR).
    pub(crate) fn pursuit_status(&mut self, guid: Guid) -> u32 {
        if self.moveto_is_active(guid) {
            return 1;
        }
        match self.take_moveto_completion(guid) {
            Some(0) => 2,
            Some(err) => 3 | (err << 16),
            None => 0,
        }
    }

    /// (2026-10-07) — the local rig's share of this tick's autonomous
    /// drive ([`Self::local_rig_autonomous_motion`]), packed for the wasm
    /// getter: `0` = none, else `1 << 31 | (forward + 1) | (turn + 1) << 16
    /// | run << 24` — each axis −1/0/+1 biased by +1, the kind-61
    /// `DriveApplied` layout plus the active bit.
    pub(crate) fn local_rig_motion_packed(&self) -> u32 {
        let Some(state) = self.local_rig_autonomous_motion else {
            return 0;
        };
        let forward: u32 = match state.forward {
            Some(ForwardLocomotion::Forward) => 2,
            Some(ForwardLocomotion::Backstep) => 0,
            None => 1,
        };
        let turn: u32 = match state.turning {
            Some(Turn::Right) => 2,
            Some(Turn::Left) => 0,
            None => 1,
        };
        let run = u32::from(state.gait == crate::client::movement_types::Gait::Run);
        (1 << 31) | forward | (turn << 16) | (run << 24)
    }

    /// MoveTo refactor phase D — the LOCAL MoveTo's body drive for one
    /// slice ([`USE_LOCAL_MOVETO_MOTION`]): the registry interp's interpreted
    /// state as body motion, as retail moves any object by its motion. The
    /// travel is `MotionInterp::ground_velocity` with the player's table
    /// bases (the manual lane's own source: RunForward at 4.0 × its speed —
    /// `params.speed` × the run rate, folded in by `apply_run_to_command` at
    /// the node's `_DoMotion` — WalkForward at the table walk, WalkBackwards
    /// at −0.65 of it) along the body's facing; the turn is the TurnRight
    /// omega × the interp's turn speed (a turn node or an aux turn, the run
    /// hold key's ×1.5 included). `None` when off, no MoveTo is active, or
    /// the capabilities are unresolved (the steer lane then drives).
    pub(crate) fn local_moveto_motion_control(
        &self,
        world: &WorldState,
        dt: Duration,
        body_id: SpatialBodyId,
        target_hint: Option<holtburger_common::position::WorldPosition>,
    ) -> Option<LocalDriveControl> {
        // A client-side pursuit (the S10 input lane — the bot's) keeps the
        // steer lane; retail has no client MoveTo to model it on. While the
        // bot-only stall recovery is perturbing a wedged walk
        // (`stall_recovery.rs`) its off-axis steer drives, as before.
        if !self.local_moveto_motion_enabled()
            || self.local_pursuit_engaged
            || self.moveto_stall.is_recovering()
        {
            return None;
        }
        let manager = self.movement_managers.get(&world.player.guid)?;
        if !manager.is_moveto_active() {
            return None;
        }
        let interp = manager.motion_interp_ref()?;
        let capabilities = world.resolve_self_movement_capabilities().ok()?;
        let pose = world.local_player_runtime_pose()?;
        let dt_s = dt.as_secs_f32();
        let heading = pose.rotation.to_heading();
        let body = interp.ground_velocity(
            capabilities.base_walk_forward_speed(),
            capabilities.base_run_forward_speed(),
            capabilities.base_sidestep_speed(),
        );
        let velocity = crate::client::movement_types::planar_velocity_for_heading(heading, body.y)
            + crate::client::movement_types::planar_velocity_for_heading(
                heading + std::f32::consts::FRAC_PI_2,
                body.x,
            );
        let state = &interp.interpreted_state;
        // TurnRight turns clockwise (heading increasing); TurnLeft rides
        // as TurnRight with a negative speed (`adjust_motion`).
        let turn_rate = if state.turn {
            capabilities.base_turn_right_speed_rad_per_sec() * state.turn_speed
        } else {
            0.0
        };
        let desired_heading = normalize_heading(heading + turn_rate * dt_s);
        let running = matches!(state.forward_command, Some(InterpretedForwardCommand::RunForward));
        Some(LocalDriveControl {
            body_id,
            desired_world_delta: velocity * dt_s,
            desired_heading: Some(desired_heading),
            // The motion's own turn rate: the consumer steps exactly
            // `rate × dt` toward `desired_heading`, i.e. lands on it.
            turn_omega_rad_s: (turn_rate != 0.0).then_some(turn_rate.abs()),
            // The steer's target pose (the indoor projection's landblock).
            target_hint,
            gait: if running { LocalDriveGait::Run } else { LocalDriveGait::Walk },
            force_grounded: false,
        })
    }

    pub(crate) fn current_local_drive_control(
        &self,
        world: &WorldState,
        dt: Duration,
    ) -> Option<LocalDriveControl> {
        if world.player.guid == Guid::NULL {
            return None;
        }

        let body_id = SpatialBodyId::LocalPlayer(world.player.guid);

        // Track B1 — suppress-while-steering. The projection drive STACKS
        // additively on top of manual WASD integration (both consume this
        // tick), so while the user is actively steering (Manual active
        // drive) we must NOT also apply the server-controlled projection
        // drive — otherwise the two deltas fight and the avatar is dragged
        // off the player's input. When the user is steering, the projection
        // is left installed (it is cleared by the reconcile on
        // completion / divergence / staleness) but its drive is skipped.
        let manual_active = matches!(
            self.active_drive,
            Some(ActiveDriveState {
                intent: ActiveDriveIntent::Manual(_),
                ..
            })
        );

        if let Some(projection) = self.server_controlled_projection.filter(|_| !manual_active) {
            let current_pose = world.local_player_runtime_pose().unwrap_or_default();
            let to_target = projection.target_pose.global_coords() - current_pose.global_coords();
            let max_step = (projection.speed_mps.max(0.1) * dt.as_secs_f32().max(0.001)).max(0.05);
            let desired_world_delta = if to_target.length_squared() <= 1e-6 {
                Vector3::zero()
            } else {
                let distance = to_target.length();
                if distance <= max_step {
                    to_target
                } else {
                    to_target.normalize() * max_step
                }
            };

            let desired_heading = if desired_world_delta.length_squared() > 1e-6 {
                Some(current_pose.heading_to(&projection.target_pose))
            } else {
                Some(projection.target_pose.rotation.to_heading())
            };

            return Some(LocalDriveControl {
                body_id,
                desired_world_delta,
                desired_heading,
                // Projection reconcile keeps the instant-heading shape.
                turn_omega_rad_s: None,
                target_hint: Some(projection.target_pose),
                // F1 (COL-21): carry the install-time `get_command` gait
                // verbatim — `speed_mps` is now real m/s and a retail
                // walk (3.12) sits above the old 1.0 threshold.
                gait: match projection.gait {
                    crate::client::movement_types::Gait::Walk => LocalDriveGait::Walk,
                    crate::client::movement_types::Gait::Run => LocalDriveGait::Run,
                },
                force_grounded: true,
            });
        }

        let intent = match self.active_drive?.intent {
            ActiveDriveIntent::Autonomous(intent) => intent,
            ActiveDriveIntent::Manual(_) => return None,
        };

        // MoveTo refactor phase D: an active MoveTo moves the body by the
        // motion it put on the local interp ([`USE_LOCAL_MOVETO_MOTION`]).
        if let Some(control) = self.local_moveto_motion_control(world, dt, body_id, intent.target_hint) {
            return Some(control);
        }

        // The steer arms (`drive_local_moveto`) store a UNIT direction —
        // "realized speed is the lane's policy" (spec §7 Q4). This seam is
        // that policy: scale by the authored MotionTable gait speed × dt
        // (the same speed source the manual lane's
        // `interpreted_velocity_for_state` realizes for RunForward /
        // WalkForward), honoring this function's contract that
        // `desired_world_delta` is pre-scaled per-slice (handle.rs tick
        // doc). Unresolvable capabilities freeze the drive exactly like
        // the manual slice's early-return (`advance_local_pose_for_
        // manual_drive_slice`).
        let capabilities = world.resolve_self_movement_capabilities().ok()?;
        let speed_mps = match intent.gait {
            crate::client::movement_types::Gait::Run => capabilities.resolved_manual_run_speed(),
            // MoveTo refactor phase D: COL-10 reverted — the table's walk
            // base, as the manual lane's `interpreted_velocity_for_state`.
            crate::client::movement_types::Gait::Walk => capabilities.base_walk_forward_speed(),
        };
        // F2 ([`ServerMoveToDrive`]) — a SERVER-commanded MoveTo on the
        // driver overrides the RUN arm with the wire `my_run_rate`
        // resolution (acclient.c:339571 -> :343463-343466) and scales
        // BOTH arms by `params.speed` (:345411). `None` = the S10
        // pursuit / JS autonomous lanes, unchanged.
        let speed_mps = match self.server_moveto_drive {
            Some(drive) => {
                let base = match intent.gait {
                    crate::client::movement_types::Gait::Run
                        if drive.run_forward_speed_mps.is_finite()
                            && drive.run_forward_speed_mps > 1e-3 =>
                    {
                        drive.run_forward_speed_mps
                    }
                    _ => speed_mps,
                };
                let modifier = if drive.speed_modifier.is_finite() && drive.speed_modifier > 0.0 {
                    drive.speed_modifier
                } else {
                    1.0
                };
                (base * modifier).max(0.1)
            }
            None => speed_mps,
        };
        let turn_omega = {
            let base = capabilities.base_turn_right_speed_rad_per_sec();
            match intent.gait {
                crate::client::movement_types::Gait::Run => base * RUN_TURN_FACTOR,
                crate::client::movement_types::Gait::Walk => base,
            }
        };

        Some(LocalDriveControl {
            body_id,
            desired_world_delta: intent.desired_world_delta * (speed_mps * dt.as_secs_f32()),
            desired_heading: intent.desired_heading,
            turn_omega_rad_s: Some(turn_omega),
            target_hint: intent.target_hint,
            gait: match intent.gait {
                crate::client::movement_types::Gait::Walk => LocalDriveGait::Walk,
                crate::client::movement_types::Gait::Run => LocalDriveGait::Run,
            },
            force_grounded: intent.force_grounded,
        })
    }

    /// Phase 4 step 3.6 — advance the local-player runtime pose by
    /// `velocity * dt` if the active drive is `Manual`. The cli's
    /// full flow runs this implicitly via `simulation::tick` →
    /// `current_local_solve_body_input` → `SpatialPhysics::solve` →
    /// `apply_solved_body_kinematics`. The wasm bundle skips the
    /// solver to keep the bundle small; this thin integrator is just
    /// enough to keep the WorldState pose advancing so
    /// `AutonomousPosition` heartbeats carry a current position.
    /// No-op when active drive is None / Autonomous (Autonomous
    /// already gets its delta via `current_local_drive_control`).
    ///
    /// Physics deep-dive 2026-06-01 (gaps 1 + 7): this is the
    /// clamp-and-subdivide entry point. The raw per-frame `dt` is
    /// bounded and split into `<= MAX_QUANTUM` slices before being
    /// fed to [`advance_local_pose_for_manual_drive_slice`], mirroring
    /// ACE's `update_object` timestep gate
    /// (`external/ACE/Source/ACE.Server/Physics/PhysicsObj.cs:4140-4190`).
    /// Under [`USE_RETAIL_QUANTUM`] the ACE shape is swapped for the
    /// retail loop ([`retail_quantum_schedule`]).
    /// Gravity, friction (`pow(1-f, q)` composes correctly per-slice),
    /// the terminal-velocity clamp, and collision all run per slice,
    /// so a frame-hitch can no longer over-integrate a fall in one
    /// giant step. Gated behind
    /// [`USE_QUANTUM_SUBDIVIDED_INTEGRATION`] (default on); when off,
    /// the old single-step path is preserved for A/B.
    pub(crate) fn advance_local_pose_for_manual_drive(&self, world: &mut WorldState, dt: Duration) {
        if !USE_QUANTUM_SUBDIVIDED_INTEGRATION {
            // Legacy single-step path (pre-2026-06-01). Retained
            // behind the flag for A/B comparison of the subdivided
            // loop. Consumes the raw, unbounded `dt` in one step.
            self.advance_local_pose_for_manual_drive_slice(world, dt);
            return;
        }

        if self.retail_quantum_enabled() {
            // Retail update_object loop (acclient.c:323123-323161) — the
            // banked carry rides the same accumulator field; retail's
            // `dt = cur_time − update_time` includes prior carry the
            // same way. Consume-skip / huge arms return carry 0.0
            // (update_time = cur_time).
            let total = world.player.physics_time_accumulator + dt.as_secs_f32();
            let (slices, carry) = retail_quantum_schedule(total);
            for quantum in slices {
                self.advance_local_pose_for_manual_drive_slice(
                    world,
                    Duration::from_secs_f32(quantum),
                );
            }
            world.player.physics_time_accumulator = carry;
            return;
        }

        // Accumulate the incoming frame time with any sub-MIN_QUANTUM
        // tail carried from prior frames. Mirrors ACE's `update_object`
        // measuring `deltaTime = CurrentTime - UpdateTime` and only
        // advancing `UpdateTime` by the *consumed* time
        // (`PhysicsObj.cs:4159-4188`) — so a stream of 60 Hz (16 ms)
        // frames accumulates here until it crosses MIN_QUANTUM and a
        // slice is integrated, matching retail's 30 Hz physics gate.
        let total = world.player.physics_time_accumulator + dt.as_secs_f32();

        // `quantum_slices` returns `None` when the accumulated time is
        // a HugeQuantum hitch (dropped, no integration; the consumed
        // time is reset below so a multi-second stall can't replay) and
        // otherwise the bounded `<= MAX_QUANTUM` slice schedule. Each
        // slice runs the full gravity / friction / collision
        // integration so the per-slice motion is bounded and a
        // frame-hitch can no longer over-integrate a fall in one step.
        let Some(slices) = quantum_slices(total) else {
            // HugeQuantum: consume the time without integrating
            // (`PhysicsObj.cs:4169-4173` sets `UpdateTime = CurrentTime`).
            world.player.physics_time_accumulator = 0.0;
            return;
        };
        let consumed: f32 = slices.iter().sum();
        for quantum in slices {
            self.advance_local_pose_for_manual_drive_slice(world, Duration::from_secs_f32(quantum));
        }
        // Carry the sub-MIN_QUANTUM tail to the next frame. ACE leaves
        // this remainder in the timer (`UpdateTime` advanced only by
        // the integrated slices).
        world.player.physics_time_accumulator = (total - consumed).max(0.0);
    }

    /// F1/F2 — effective predicate for the retail quantum loop shape:
    /// the [`USE_RETAIL_QUANTUM`] const default overridden by the
    /// `?retailQuantum=on` runtime carrier. Both call sites (this file
    /// + client/simulation.rs) read through here.
    pub(crate) fn retail_quantum_enabled(&self) -> bool {
        self.retail_quantum_runtime.unwrap_or(USE_RETAIL_QUANTUM)
    }

    /// F1/F2 — [`retail_quantum_schedule`] surfaced for the tick spine
    /// (client/simulation.rs), which reaches this module only through
    /// the `MovementSystem` re-export.
    pub(crate) fn retail_quantum_schedule(dt_secs: f32) -> (Vec<f32>, f32) {
        retail_quantum_schedule(dt_secs)
    }

    /// One bounded integration slice (`quantum <= MAX_QUANTUM`).
    /// Factored out of [`advance_local_pose_for_manual_drive`] by the
    /// physics deep-dive 2026-06-01 quantum-subdivision work; the
    /// caller bounds and subdivides the incoming frame `dt` and feeds
    /// each slice here. The body is the original per-frame integrator
    /// (friction smoothing, lateral collision clamp, airborne gravity
    /// arc, floor-Z snap, rotation prediction) advanced by exactly one
    /// quantum.
    fn advance_local_pose_for_manual_drive_slice(&self, world: &mut WorldState, dt: Duration) {
        // Arrival placement — BEFORE the first transition slice. A teleport /
        // force-blip resync can land the capsule embedded in an env-cell wall;
        // retail de-embeds it with a PLACEMENT transition on arrival
        // (`find_placement_position`, acclient.c:313341). Runs once per pending
        // arrival (self-clears), so the movement below sweeps from the corrected
        // pose.
        self.consume_pending_arrival_placement(world);
        // A6-T1 (W3+ S7) — under the unified-transition gate the slice
        // routes through the retail substep pipeline.
        //
        // DEAD UNDER CURRENT GATES: every statement after this `return`, to the
        // end of this fn, is unreachable in the shipped build.
        // `unified_transition_enabled()` is `USE_UNIFIED_TRANSITION ||
        // self.unified_transition_runtime` — an OR-only carrier — and
        // `USE_UNIFIED_TRANSITION` is `true`, so no URL flag
        // (`?unifiedTransition=off` included) can reach the legacy body. It is
        // retained as the A/B revert target: flipping that const to `false`
        // restores it. Live edge/lip behaviour therefore comes from the dat-port
        // `CTransition::edge_slide` (holtburger-dat transition/driver_spine.rs,
        // acclient.c:312685), NOT from the `attempt_precipice_slide` /
        // `USE_PRECIPICE_SLIDE_REENTRY` / `stamp_leave_ground_velocity` calls
        // below, which now execute only under unit tests.
        if self.unified_transition_enabled() {
            let _ = self.advance_manual_slice_via_transition(world, dt);
            return;
        }
        let Some(active) = self.active_drive else {
            return;
        };
        let ActiveDriveIntent::Manual(state) = active.intent else {
            return;
        };
        let Some(mut pose) = world.local_player_runtime_pose() else {
            return;
        };
        // F4-2 (bughunt 2026-06-09) — slice-entry landblock-local XY, captured
        // before any lateral move, so the outdoor walkable-slope gate can
        // revert an uphill advance onto a non-walkable cliff face. Same frame
        // as `pose.coords` throughout the slice (rebucket runs only at the
        // end), so the revert is consistent.
        let entry_local_xy = (pose.coords.x, pose.coords.y);
        let heading = pose.rotation.to_heading();
        let capabilities = match world.resolve_self_movement_capabilities() {
            Ok(c) => c,
            Err(_) => return,
        };
        // STAGE 1 (2026-06-11) velocity-source swap: under the gate the
        // planar target comes from the CMotionInterp port (raw →
        // interpreted → authored-cycle-base × speed_mod, DESIGN.md §2);
        // the legacy axis helpers stay the default path and the gate-OFF
        // identity is pinned by the motion_interp identity test. ONLY
        // where this number comes from changes — the 30 Hz slicing,
        // step-up/down, edge-slide, ground-snap and collision paths below
        // consume it unchanged.
        let target_velocity = if USE_INTERPRETED_VELOCITY {
            interpreted_velocity_for_state(heading, state, &capabilities)
        } else {
            local_velocity_for_state(heading, state, &capabilities)
        };
        // G-7 / F1-6 — StandingLongJump root: while a standstill jump
        // charge is held the locomotion target is suppressed (turning
        // stays allowed via `omega` below), mirroring retail
        // `DoInterpretedMotion`'s StandingLongJump branch
        // (MotionInterp.cs:458-476). Inert unless the wasm
        // `jumpChargeBegin` export set the flag (?longJump=on).
        let target_velocity = if world.player.standing_long_jump_charge {
            Vector3::zero()
        } else {
            target_velocity
        };
        // Phase 2 (Cohere-D, 2026-05-12): also compute angular velocity
        // from the manual drive state so we can apply local rotation
        // prediction below. Prior to this, the manual integrator only
        // updated `pose.coords` — `pose.rotation` was left server-
        // authoritative, so Q/E felt dead until the next
        // `UpdateMotion` broadcast roundtrip (50-200 ms latency).
        // Mirrors how the 2D path's per-rAF prediction tick locally
        // integrates heading at `index.html:6388-6395`.
        let omega = local_omega_for_state(state, &capabilities);
        let dt_s = dt.as_secs_f32();

        // Wave 10 Phase 10.3 (2026-05-26): friction-decay + accel-cap
        // velocity smoothing.
        //
        // Prior waves used `target_velocity` directly for the per-tick
        // delta — input changes flipped the velocity vector instantly.
        // The smell-test scenario (jump backwards, hold W on touchdown)
        // teleported the player's lateral velocity from -backward to
        // +forward in a single tick, which read as a visual snap.
        //
        // The retail behaviour, per `CPhysicsObj::calc_friction` at
        // `external/GDL/PhatSDK/PhysicsObj.cpp:521-561`, is a per-tick
        // multiplicative decay on `m_velocityVector` gated by
        // `transient_state & ON_WALKABLE_TS` (`PhysicsObj.cpp:523`).
        // Acceleration is applied separately via `m_Acceleration` in
        // `UpdatePhysicsInternal` (`PhysicsObj.cpp:594-598`). We don't
        // port the full retail pipeline (the `apply_raw_movement` chain
        // sets `m_velocityVector` to the input target directly, then
        // friction-decays it); instead we approximate the
        // smoothing-toward-target with a per-axis accel cap and a
        // gentler friction coefficient
        // (`PLAYER_GROUND_FRICTION_PER_SEC = 0.5` in
        // `movement/common.rs`, vs retail's 0.95) so the accel cap can
        // hold the smoothed velocity within a small percent of the
        // input target at steady state.
        //
        // The Z axis is NOT touched here — `vertical_velocity` is
        // managed separately by the jump/fall arcs (see lines
        // 841-848). We only smooth X/Y.
        //
        // When airborne, the trajectory is LOCKED to the launch velocity —
        // mid-air WASD does NOT re-aim it (no mid-air steering), matching
        // retail. ACE's `MotionInterp.contact_allows_move`
        // (`MotionInterp.cs:584`) returns false for forward/sidestep
        // velocity-bearing motions while there is no Contact, so a new
        // forward/strafe command cannot drive a position delta in the air;
        // the world-space planar velocity stamped at launch
        // (`LeaveGround` / `get_leave_ground_velocity`, `MotionInterp.cs:192`)
        // carries the body through the arc unchanged. The rig FACING can
        // still turn in flight (TurnRight/TurnLeft are exempt from the
        // contact gate) — that is handled by the omega path below, which
        // rotates `pose.rotation` only and never re-derives this frozen
        // world-space velocity.
        let normal = world
            .player
            .last_contact_plane
            .map(|(p, _)| p.normal)
            .or_else(|| {
                if !pose.is_indoors() {
                    let g = pose.global_coords();
                    world.terrain_normal_at(g.x, g.y)
                } else {
                    None
                }
            })
            .unwrap_or(Vector3::new(0.0, 0.0, 1.0));

        let is_steep_unwalkable = normal.z < holtburger_world::spatial::FLOOR_Z;

        let smoothed_planar = if world.player.is_airborne {
            // Airborne — use the frozen launch velocity verbatim. Do NOT
            // recompute from `target_velocity` (that would let new WASD
            // redirect the trajectory mid-air). `current_planar_velocity`
            // is WORLD-FRAME (see `local_velocity_for_state` in
            // `common.rs`, which rotates the magnitudes by heading), so it
            // is applied to position below WITHOUT re-rotating by the
            // in-flight heading.
            world.player.stop_coasting = None;
            world.player.current_planar_velocity
        } else if is_steep_unwalkable {
            // Feature 23: Steep Slope Sliding (N.z < FLOOR_Z)
            // Suppress WASD linear translation while preserving yaw turning.
            // Downward gravity projected along slope tangent drives downhill slide.
            world.player.stop_coasting = None;
            let mut v = Vector3::new(
                world.player.current_planar_velocity.x,
                world.player.current_planar_velocity.y,
                world.player.vertical_velocity,
            );
            let a_tangent = holtburger_world::spatial::slope_tangent_gravity(normal, -9.8000002);
            v.x += a_tangent.x * dt_s;
            v.y += a_tangent.y * dt_s;
            v.z += a_tangent.z * dt_s;

            let vel_mag_sq = v.length_squared();
            calc_friction(
                &mut v,
                normal,
                vel_mag_sq,
                PLAYER_GROUND_FRICTION_RETAIL,
                world.player.is_sledding,
                dt_s,
            );

            let mag_sq = v.length_squared();
            if mag_sq > MAX_VELOCITY * MAX_VELOCITY {
                let len = mag_sq.sqrt();
                v = (v / len) * MAX_VELOCITY;
            }

            world.player.current_planar_velocity.x = v.x;
            world.player.current_planar_velocity.y = v.y;
            world.player.current_planar_velocity.z = 0.0;
            world.player.vertical_velocity = v.z;
            Vector3::new(v.x, v.y, 0.0)
        } else if USE_INTERPRETED_VELOCITY {
            let is_stopped = world.scene.local_server_controlled()
                || self.command_interpreter.as_ref().map_or(false, |i| i.controlled_by_server)
                || world.player.standing_long_jump_charge;
            let target_mag_sq = target_velocity.x * target_velocity.x + target_velocity.y * target_velocity.y;
            let mut v = if is_stopped {
                world.player.stop_coasting = None;
                world.player.is_sledding = false;
                Vector3::zero()
            } else if target_mag_sq > f32::EPSILON {
                // Active linear drive on walkable ground
                world.player.stop_coasting = None;
                world.player.is_sledding = false;
                let mut v_active = target_velocity;
                v_active.z = 0.0;
                v_active
            } else if world.player.is_sledding {
                // SLEDDING GLIDE (Feature 24): passive high-speed glide when no WASD is pressed on slope > 10°
                world.player.stop_coasting = None;
                let mut v = Vector3::new(
                    world.player.current_planar_velocity.x,
                    world.player.current_planar_velocity.y,
                    world.player.vertical_velocity,
                );
                let a_tangent = holtburger_world::spatial::slope_tangent_gravity(normal, -9.8000002);
                v.x += a_tangent.x * dt_s;
                v.y += a_tangent.y * dt_s;
                v.z += a_tangent.z * dt_s;

                let vel_mag_sq = v.length_squared();
                calc_friction(
                    &mut v,
                    normal,
                    vel_mag_sq,
                    PLAYER_GROUND_FRICTION_RETAIL,
                    world.player.is_sledding,
                    dt_s,
                );

                let mag_sq = v.length_squared();
                if mag_sq > MAX_VELOCITY * MAX_VELOCITY {
                    let len = mag_sq.sqrt();
                    v = (v / len) * MAX_VELOCITY;
                }

                if mag_sq < holtburger_world::spatial::SLEDDING_LOW_VELOCITY_SQ {
                    v = Vector3::zero();
                    world.player.is_sledding = false;
                }

                world.player.current_planar_velocity.x = v.x;
                world.player.current_planar_velocity.y = v.y;
                world.player.current_planar_velocity.z = 0.0;
                world.player.vertical_velocity = v.z;

                Vector3::new(v.x, v.y, 0.0)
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

            // Terminal velocity clamp: 50.0 m/s
            let mag_sq = v.x * v.x + v.y * v.y;
            if mag_sq > MAX_VELOCITY * MAX_VELOCITY {
                let len = mag_sq.sqrt();
                v.x = (v.x / len) * MAX_VELOCITY;
                v.y = (v.y / len) * MAX_VELOCITY;
            }

            // Low-speed cutoff snapping: snap to 0 when magnitude < 0.25 m/s
            let threshold_sq =
                PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC * PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC;
            if v.x * v.x + v.y * v.y < threshold_sq {
                v.x = 0.0;
                v.y = 0.0;
                world.player.stop_coasting = None;
            }

            world.player.current_planar_velocity = v;
            v
        } else {
            // Grounded: apply friction decay + accel cap, then snap to
            // zero below the small-velocity threshold.
            let mut v = world.player.current_planar_velocity;

            // Physics deep-dive 2026-06-01 (Dimension 3) — contact-plane
            // projection + SLEDDING overrides, faithful to ACE
            // `PhysicsObj.calc_friction` (`PhysicsObj.cs:2120-2141`).
            //
            // Resolve the contact-plane normal under the feet (retail's
            // `ContactPlane.Normal`). Indoors with baked triangles we use
            // the real floor-triangle normal so the projection strips the
            // into-surface velocity component on a ramp; everywhere else
            // (outdoor heightmap — locally flat per terrain sample — or a
            // not-yet-baked / off-floor cell) we fall back to the flat
            // `(0,0,1)` normal, which makes the projection a no-op (the
            // velocity store is already planar, `v.z == 0`). On flat
            // ground this is identical to the prior scalar decay.
            let contact_normal = if pose.is_indoors() {
                let cell_id = world.scene.current_cell(&pose);
                let triangles = world.scene.cell_triangles(cell_id);
                let global = pose.global_coords();
                let ceiling = world
                    .scene
                    .cell_aabb(cell_id)
                    .map(|a| a.max.z + 1.0)
                    .unwrap_or(pose.coords.z + 100.0);
                holtburger_world::spatial::floor_normal_under(
                    triangles, global.x, global.y, ceiling,
                )
                .unwrap_or(Vector3::new(0.0, 0.0, 1.0))
            } else {
                Vector3::new(0.0, 0.0, 1.0)
            };

            // The coefficient is the contested knob. The projection /
            // SLEDDING fidelity rides along regardless (see
            // `USE_RETAIL_GROUND_FRICTION` — default-OFF means keep `0.5`).
            let friction = if USE_RETAIL_GROUND_FRICTION {
                PLAYER_GROUND_FRICTION_RETAIL
            } else {
                PLAYER_GROUND_FRICTION_PER_SEC
            };

            // SLEDDING gate: retail's `calc_friction` only consults the
            // SLEDDING branches when `State.HasFlag(PhysicsState.Sledding)`
            // (`PhysicsObj.cs:2130`). That is a discrete object state — set
            // for ice/sled physics objects, NOT for a normally-walking
            // player. We don't carry the Sledding state bit on the local
            // player and a walking player is never sledding, so this is
            // `false` (matching retail: the sledding branches are dead for
            // a non-sledding object). The branches are nonetheless fully
            // ported + unit-tested in `calc_friction` so a future
            // sled/ice-physics object can drive them faithfully.
            //
            // Keeping this `false` is also what preserves flat-ground
            // walking exactly: with `normal = (0,0,1)` a geometric-only
            // sledding gate would (wrongly) fire the near-flat high-speed
            // glide on every level-ground run.
            let sledding = false;

            // `velocity_mag2` is the pre-projection magnitude, matching ACE
            // (`UpdatePhysicsInternal` passes `Velocity.LengthSquared()`).
            // The planar store keeps `v.z == 0` so this is the true 3D
            // magnitude on flat ground; on a ramp the small into-surface
            // component the projection then removes is what reduces the
            // horizontal speed.
            let velocity_mag2 = v.x * v.x + v.y * v.y;
            calc_friction(
                &mut v,
                contact_normal,
                velocity_mag2,
                friction,
                sledding,
                dt_s,
            );
            // Our velocity store is planar by contract — Z is owned by the
            // jump/fall arc + floor-Z snap below, not by this lateral
            // smoother. On a sloped contact normal the projection above
            // introduces a vertical component (`v.z = -normal.z * angle`);
            // keep its *horizontal* effect (the reduced `v.x`/`v.y`) and
            // discard the Z so it can't leak into the planar store or the
            // world-space delta. On flat ground `v.z` is already 0.
            v.z = 0.0;

            // Move toward target with per-axis accel cap. Retail has no
            // explicit cap (uses friction-only smoothing); this is a
            // game-feel addition to make direction changes ramp through
            // zero. The user flagged this constant as "tune-later".
            let accel_step = PLAYER_LATERAL_ACCELERATION_CAP_M_PER_SEC_SQ * dt_s;
            for (cur, tgt) in [(&mut v.x, target_velocity.x), (&mut v.y, target_velocity.y)] {
                let delta = tgt - *cur;
                let clamped = delta.clamp(-accel_step, accel_step);
                *cur += clamped;
            }
            // small-velocity snap (PhysicsObj.cpp:589-592).
            let mag_sq = v.x * v.x + v.y * v.y;
            let threshold_sq =
                PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC * PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC;
            // The snap fires only when both the target and the current
            // velocity are below the threshold — otherwise the player
            // is actively accelerating from rest, and snapping would
            // kill the ramp-up. This matches the spirit of retail's
            // gate (`velocity_mag2 < small_velocity^2`): the player
            // has stopped requesting movement, so kill residual drift.
            let target_mag_sq =
                target_velocity.x * target_velocity.x + target_velocity.y * target_velocity.y;
            if mag_sq < threshold_sq && target_mag_sq < threshold_sq {
                v.x = 0.0;
                v.y = 0.0;
            }
            world.player.current_planar_velocity = v;
            v
        };

        // Build the world-space delta. X/Y come from the smoothed
        // velocity; Z still flows from `target_velocity.z` so the
        // existing airborne integrator below can override with the
        // gravity arc when `is_airborne`.
        let raw_delta = Vector3::new(
            smoothed_planar.x * dt_s,
            smoothed_planar.y * dt_s,
            if is_steep_unwalkable || world.player.is_sledding {
                world.player.vertical_velocity * dt_s
            } else {
                target_velocity.z * dt_s
            },
        );
        // Lateral (X/Y) clamp. Two paths:
        //   - Outdoor: Phase 6 step B sweep-sphere against the
        //     per-cell `building_aabb_index`. Z stays raw so the
        //     terrain-Z snap below can do its job.
        //   - Indoor:  Phase 6 follow-on (academy rubberband fix,
        //     2026-05-10) — clamp the proposed lateral motion to the
        //     interior of the player's current EnvCell's world-space
        //     AABB (already populated by Phase 6D). Without this the
        //     player walks straight through dungeon walls because
        //     `building_aabb_index` is outdoor-only; the divergence
        //     between the client's predicted pose and ACE's
        //     authoritative cell-bounded pose is what surfaces as
        //     visible rubberbanding. Falls back to no-clamp when the
        //     cell hasn't been baked yet (lazy `fetchEnvCellsInLand-
        //     block` path) or the player has drifted outside every
        //     cell — in the latter case the next server `Update-
        //     Position` will snap them back inside, after which this
        //     clamp engages and keeps them there.
        // Pre-bake gate: indoor cell whose physics_polygons +
        // cell AABB haven't been baked yet. Detected once so the
        // lateral clamp, the Z delta, and the floor-Z snap all
        // agree to leave `pose` exactly where the server seeded
        // it. The first frame after `[phase6.G] drained …` flips
        // this false and full prediction engages.
        // Terrain→EnvCell entry (2026-06-02): retail/ACE write the new
        // ObjCellID CLIENT-LOCALLY on every transition (find_cell_list /
        // check_building_transit, acclient.c:318229/348110) — the server
        // never participates in the entry decision. holtburger previously
        // left `pose.landblock_id` server-authoritative and never
        // re-derived it locally, so a player walking into a cottage — an
        // EnvCell with no outdoor building AABB — passed through the shell
        // until the next server UpdatePosition flipped them indoors (the
        // clip-through window). Mirror retail: when the predicted pose is
        // still outdoor but the capsule has reached a loaded EnvCell hull,
        // flip `landblock_id` to that cell NOW so `is_indoors()` selects
        // the per-poly cell-wall clamp below THIS tick. The server's
        // authoritative id confirms it (identical) or gently corrects it
        // (constrain_local_pose_toward) on the next packet; a hard
        // AuthoritativeBodySync::Reset still overrides. Runs BEFORE
        // `indoor_unbaked` and the `is_indoors()` branch so they all see
        // the flipped pose this tick.
        // Collision round 3, issue 4: entry is retail's `point_in_cell` at
        // `sphere[0].center` (acclient.c:347039-347047), as in the faithful
        // driver — the player's low Setup sphere centre, radius 0 — not "a
        // 0.4 m feet sphere touches the hull".
        if USE_LOCAL_ENVCELL_ENTRY
            && !pose.is_indoors()
            && let Some(entered) = world.scene.entered_envcell_for_outdoor_pose(
                &{
                    let mut centre = pose;
                    centre.coords.z +=
                        holtburger_world::spatial::transition::PLAYER_SETUP_SPHERE_LOW_Z;
                    centre
                },
                0.0,
            )
        {
            pose.landblock_id = Guid(entered);
        }

        // EnvCell→terrain EXIT (B11, 2026-06-09): the symmetric inverse
        // of the entry flip above. The entry flip latches `is_indoors()`
        // on building entry; without this inverse the
        // `clamp_delta_to_cell_interior` net (below) boxes the player
        // inside the cell AABB forever — they can enter a cottage/mansion
        // but the doorway becomes an invisible wall on the way out.
        // Retail `check_building_transit` re-derives cell membership from
        // geometry every tick in BOTH directions; mirror the exit half so
        // entry and exit are symmetric. Same `USE_LOCAL_ENVCELL_ENTRY`
        // flag (entry/exit MUST move together) and same pre-`indoor_-
        // unbaked` / pre-`is_indoors()` ordering so the whole tick sees
        // the flipped pose. `exited_envcell_to_outdoor` self-guards
        // against unbaked indoor geometry (returns None) so a half-loaded
        // cell never ejects the player mid-room; the AABB-net relaxation
        // in the indoor branch below is what actually lets the capsule
        // reach the doorway so this flip can fire next tick.
        if USE_LOCAL_ENVCELL_ENTRY
            && pose.is_indoors()
            && let Some(outdoor) = world
                .scene
                .exited_envcell_to_outdoor(&pose, holtburger_world::spatial::PLAYER_CAPSULE_RADIUS)
        {
            pose.landblock_id = Guid(outdoor);
        }

        let indoor_unbaked = if pose.is_indoors() {
            let cell_id = world.scene.current_cell(&pose);
            world.scene.cell_triangles(cell_id).is_empty()
                && world.scene.cell_aabb(cell_id).is_none()
        } else {
            false
        };
        let lateral = Vector3::new(raw_delta.x, raw_delta.y, 0.0);
        // Physics deep-dive 2026-06-01 (gap 3 follow-up: edge_slide).
        // The indoor per-poly wall clamp also surfaces the XY contact-
        // plane normal of the earliest wall it hit (or `None`). The
        // step-up-refused branch below consults it to slide the blocked
        // residual along the wall tangent instead of stopping dead. The
        // outdoor building clamp does not expose a normal yet, so
        // edge_slide is indoor-only this pass (the common case — risers
        // taller than the step-up height live in dungeons / buildings).
        let mut cell_wall_normal: Option<Vector3> = None;
        let lateral_clamped = if pose.is_indoors() {
            // 2026-05-10 indoor collision: prefer per-polygon
            // wall-clamp against the cell's `physics_polygons`
            // (Phase 6 step G) when triangles are loaded; fall back
            // to the cell-AABB containment clamp when they aren't.
            // The per-poly clamp handles non-rectangular cells
            // (L-shapes, corridors with bends, doorways) accurately;
            // the AABB clamp is the safety net while the lazy
            // physics-bake catches up after a landblock entry.
            //
            // Pre-bake gate (academy rubberband fix follow-on
            // 2026-05-10): when neither the cell AABB nor any
            // physics triangles have been loaded yet — typical for
            // the first few seconds after entity seed before
            // `fetchEnvCellsInLandblock` finishes its async bake —
            // refuse to predict any indoor motion. Without this,
            // the integrator runs unclamped, the heartbeat ships
            // positions ACE rejects, and the resulting force-
            // reposition snaps the player back to spawn (the
            // "moves a little, snaps back" symptom). With this
            // gate, the heartbeat keeps repeating the last server-
            // confirmed pose until the bake completes; rotation
            // flow is unaffected since rotation flows through
            // `UpdateMotion` (server-driven), not this integrator.
            let cell_id = world.scene.current_cell(&pose);
            let triangles = world.scene.cell_triangles(cell_id);
            let cell_aabb_opt = world.scene.cell_aabb(cell_id);
            // PR-RR 2026-05-23: open-door exclusion list — cell-mesh
            // sweeps skip triangles whose centroid sits inside any of
            // these. Lets the player walk through doors whose collision
            // panel is part of the EnvCell BSP (the common indoor
            // case). Empty when no doors are open near the player; the
            // sweep no-ops on empty exclusion via the existing
            // `exclusion_aabbs.is_empty()` short-circuit.
            let exclusion_aabbs = world.scene.open_door_exclusion_aabbs_near(&pose);
            if triangles.is_empty() && cell_aabb_opt.is_none() {
                Vector3::zero()
            } else {
                let pre_clamped = if !triangles.is_empty() {
                    // CalcNumSteps substepping (2026-06-01): route the
                    // cell-wall sweep through the flag-gated dispatch.
                    // With `USE_SUBSTEP_TRANSITION` OFF (DEFAULT) the
                    // dispatch takes the single-pass `_with_normal`
                    // branch, so the shipped solver behaviour is
                    // bit-for-bit unchanged; ON it subdivides a fast
                    // lateral move into `ceil(dist/radius)` collide+slide
                    // sub-segments (retail non-viewer
                    // `Transition.CalcNumSteps`) so fast motion can't
                    // tunnel a thin wall and a diagonal into an L-corner
                    // engages a wall the single pass misses. Either way
                    // it returns the same `(clamped, normal)` shape.
                    let (clamped, normal) =
                        holtburger_world::spatial::clamp_delta_against_cell_walls_dispatch(
                            triangles,
                            &pose,
                            lateral,
                            holtburger_world::spatial::PLAYER_CAPSULE_RADIUS,
                            holtburger_world::spatial::PLAYER_CAPSULE_HEIGHT,
                            &exclusion_aabbs,
                        );
                    // Surface the wall normal for the edge_slide path.
                    // Under substepping this is the LAST sub-segment's
                    // wall normal (the `LastKnownContactPlane` hook for
                    // the deferred cliff_slide cross-product — see the
                    // TODO in `clamp_delta_against_cell_walls_substepped`).
                    cell_wall_normal = normal;
                    clamped
                } else {
                    lateral
                };
                // Always also apply the AABB containment clamp as a
                // safety net — even with per-poly walls, an L-shaped
                // cell whose wall triangles are missing on one segment
                // could let the player drift out of the AABB. Cheap
                // and idempotent on top of per-poly.
                //
                // PR-RR.1 2026-05-23: bypass the safety net when an
                // open door is within range — the cell AABB stops at
                // the doorway, so containment clamp crops the player's
                // delta right at the door even with the panel polys
                // already excluded. Per-poly walls + door-entity
                // ETHEREAL filter are sufficient inside the doorway
                // (any nearby wall triangle would have caught us in
                // the prior pass). Trade-off: temporarily disables the
                // L-shaped-cell drift defence when standing next to
                // an open door — acceptable for the door-walk-through
                // UX. Proper fix is a multi-cell containment variant
                // that consults the portal graph (see
                // docs/FOLLOW_ONS.md "Cell-AABB containment vs.
                // doorway crossing").
                // B11 doorway relaxation (2026-06-09): also bypass the
                // cell-AABB containment net for a building's ground-floor
                // EXIT room (a cell with an outdoor-exit portal) once its
                // per-poly walls are loaded. The cell AABB stops at the
                // doorway, so the net would crop the player's exit delta
                // right at the door — boxing them in even though the per-
                // poly walls already model the opening. Without this the
                // capsule centre can never leave the AABB, so the EXIT
                // flip above never trips and you can enter a house but
                // never walk back out. Scoped tight on purpose: ONLY
                // outdoor-exit cells (interior dungeon cells keep the net
                // — they have no door to the terrain) and ONLY when
                // `triangles` are present (real walls to fall back on, so
                // we don't trade the doorway gap for unclamped drift).
                // Tied to the same `USE_LOCAL_ENVCELL_ENTRY` flag as the
                // entry/exit flips so the whole transition feature toggles
                // as a unit.
                // 2026-06-15 — extended the B11 relaxation from outdoor-exit
                // rooms to INTERIOR room-to-room doorways. The per-cell AABB
                // net stops at the current room's AABB face, which sits across
                // an interior doorway, so it crops the player's delta there =
                // the room-to-room invisible wall (e.g. Holtburg cottage cell
                // 0xA9B40101, interior portals only). `at_interior_doorway`
                // gates on a LOADED neighbour AABB within a capsule radius so a
                // `visible_cells` PVS edge can't over-relax (wall-through). The
                // `!triangles.is_empty()` guard keeps the per-poly walls as the
                // backstop, so we never trade the doorway gap for unclamped drift.
                let doorway_relax = USE_LOCAL_ENVCELL_ENTRY
                    && !triangles.is_empty()
                    && (world.scene.cell_has_outdoor_exit(cell_id)
                        || world.scene.at_interior_doorway(
                            &pose,
                            cell_id,
                            holtburger_world::spatial::PLAYER_CAPSULE_RADIUS,
                        ));
                match cell_aabb_opt {
                    Some(aabb) if exclusion_aabbs.is_empty() && !doorway_relax => {
                        holtburger_world::spatial::clamp_delta_to_cell_interior(
                            &pose,
                            pre_clamped,
                            &aabb,
                            holtburger_world::spatial::PLAYER_CAPSULE_RADIUS,
                        )
                    }
                    _ => pre_clamped,
                }
            }
        } else {
            let candidates = world.scene.building_aabbs_near_pose(&pose);
            if candidates.is_empty() {
                lateral
            } else if USE_OUTDOOR_WALL_NORMALS {
                let (clamped, normal) =
                    holtburger_world::spatial::clamp_delta_against_buildings_with_normal(
                        &candidates,
                        &pose,
                        lateral,
                        holtburger_world::spatial::PLAYER_CAPSULE_RADIUS,
                    );
                // Surface the wall normal for the edge_slide / cliff_slide
                // stages, mirroring the indoor polygon-clamp path above.
                cell_wall_normal = normal;
                clamped
            } else {
                holtburger_world::spatial::clamp_delta_against_buildings(
                    &candidates,
                    &pose,
                    lateral,
                    holtburger_world::spatial::PLAYER_CAPSULE_RADIUS,
                )
            }
        };
        // BSP collision PASS 1 (2026-06-02, DATA LA) — DEFAULT-OFF.
        // Use the faithful physics-BSP `sphere_intersects_solid` walk as
        // the AUTHORITATIVE "is the requested target solid" test,
        // replacing the flat-triangle-bag verdict for the static
        // blocking case. The flat-tri `lateral_clamped` above already
        // carries the slide/back-off the integrator falls back to when
        // the target IS solid; here we only OVERRIDE it to the full
        // requested move when the BSP confirms the un-clamped target is
        // clear (the triangle bag was over-clamping a passable opening,
        // e.g. a doorway whose panel triangles cross the swept circle).
        // Indoor-only (the BSP is per-EnvCell); a cell with no parsed
        // BSP no-ops and the flat-tri result stands. See `USE_PHYSICS_BSP`.
        let lateral_clamped = if USE_PHYSICS_BSP
            && pose.is_indoors()
            && !indoor_unbaked
            && lateral.length_squared() > 1e-10
        {
            let cell_id = world.scene.current_cell(&pose);
            if world.scene.cell_physics_bsp(cell_id).is_some() {
                // Probe the player capsule at the FULLY-REQUESTED
                // (un-clamped) end pose with the low+high two-sphere
                // cylinder. `feet_world_z` is the bottom of the capsule
                // at the current Z (the lateral move doesn't change Z).
                let global = pose.global_coords();
                let target_xy = (global.x + lateral.x, global.y + lateral.y);
                let feet_world_z = global.z;
                let target_solid = world.scene.cell_physics_bsp_solid(
                    cell_id,
                    target_xy,
                    feet_world_z,
                    holtburger_world::spatial::PLAYER_CAPSULE_RADIUS,
                    holtburger_world::spatial::PLAYER_CAPSULE_HEIGHT,
                );
                if target_solid {
                    // BSP confirms a wall at the target — keep the
                    // flat-tri slide/back-off (the working solver owns
                    // the resolution; PASS 1 does not reimplement the
                    // retail Transition slide state machine).
                    lateral_clamped
                } else {
                    // BSP says the target is clear — take the full
                    // requested move (the triangle bag over-clamped).
                    cell_wall_normal = None;
                    lateral
                }
            } else {
                lateral_clamped
            }
        } else {
            lateral_clamped
        };
        // Track B4 outdoor-static collision (Tier 1, AABB-only,
        // 2026-06-08): clamp the (building/indoor-clamped) lateral
        // delta against the outdoor non-building statics near the
        // player (trees, signs, props from `LandblockInfo.objects`,
        // the `Stab` list with `is_building == false`). These get NO
        // player collision in the shipped solver — the indoor/building
        // passes above only cover EnvCell mesh + building AABBs, and
        // the statics-AABB index had no live consumer here (only the
        // camera sweep read it). ACE's `PhysicsObj.FindObjCollisions`
        // tests the mover against every nearby `PhysicsState::Static`
        // object via its physics geometry; Tier-1 approximates that
        // with a coarse stop-and-slide against each static's world-
        // space AABB. Mirrors `clamp_delta_against_buildings_with_-
        // normal`'s math (swept-sphere clamp + one slide iteration)
        // but inlined here because the per-static-AABB clamp has no
        // wall-normal consumer (statics don't feed edge/cliff-slide).
        //
        // Tier-2 (per-static physics-BSP, the faithful FindObjCollisions
        // polygon test) and the swept `BSPTree.find_collisions` port are
        // a deferred follow-on; this pass is AABB-only.
        let lateral_clamped = if lateral_clamped.length_squared() <= 1e-10 {
            lateral_clamped
        } else {
            // Broad-phase: the scene query already restricts to the
            // pose's landblock + the immediate 3x3 neighbour ring, and
            // outdoor statics fan-in is small (Holtburg's central LB
            // has ~70). Empty candidate sets early-out before any
            // swept-sphere math, so dense LBs stay cheap.
            let mut candidates = world.scene.statics_aabbs_near_pose(&pose);
            // B4 Tier-2 (2026-06-09): when the static-BSP gate is on, cede
            // statics that carry a precise BSP from this coarse-AABB sweep
            // — the BSP push-out below handles them so the capsule can
            // approach the true surface instead of stopping at the 8-corner
            // bound. BSP-less statics keep the AABB clamp. When the gate is
            // off this is a no-op (every entry has `has_bsp == false`), so
            // Tier-1 stays byte-identical.
            if USE_STATIC_BSP {
                candidates.retain(|c| !c.has_bsp);
            }
            if candidates.is_empty() {
                lateral_clamped
            } else {
                let radius = holtburger_world::spatial::PLAYER_CAPSULE_RADIUS;
                match holtburger_world::spatial::sweep_sphere_against_static_aabbs(
                    &candidates,
                    &pose,
                    lateral_clamped,
                    radius,
                ) {
                    None => lateral_clamped,
                    Some(hit) => {
                        // Stop short of the static (back off a hair so
                        // the capsule never rests exactly on the face),
                        // then attempt a single slide along the hit
                        // plane against the same candidate set. Same
                        // shape as the building clamp's slide pass.
                        let delta = lateral_clamped;
                        let backoff = 1e-3;
                        let safe_t = (hit.t - backoff / delta.length().max(1e-6)).max(0.0);
                        let stopped_delta = delta * safe_t;
                        let remaining = delta * (1.0 - safe_t);
                        let into_normal = remaining.dot(&hit.normal);
                        let slide = remaining - hit.normal * into_normal;
                        if slide.length_squared() <= 1e-10 {
                            stopped_delta
                        } else {
                            let slide_pose = holtburger_common::position::WorldPosition {
                                landblock_id: pose.landblock_id,
                                coords: Vector3::new(
                                    pose.coords.x + stopped_delta.x,
                                    pose.coords.y + stopped_delta.y,
                                    pose.coords.z + stopped_delta.z,
                                ),
                                rotation: pose.rotation,
                            };
                            let slide_clamped =
                                match holtburger_world::spatial::sweep_sphere_against_static_aabbs(
                                    &candidates,
                                    &slide_pose,
                                    slide,
                                    radius,
                                ) {
                                    Some(slide_hit) => {
                                        slide
                                            * (slide_hit.t - backoff / slide.length().max(1e-6))
                                                .max(0.0)
                                    }
                                    None => slide,
                                };
                            stopped_delta + slide_clamped
                        }
                    }
                }
            }
        };
        // B4 Tier-2 (2026-06-09): per-static physics-BSP push-out. After
        // the coarse-AABB sweep (which, under USE_STATIC_BSP, now covers
        // only BSP-less statics), resolve the capsule OUT of any precise
        // static BSP it penetrates at the post-clamp target. Push-out only
        // — fine for walking-speed locomotion (per-tick step ≪ trunk
        // radius); the swept stop is the deferred follow-on. Lateral push
        // only: the Z displacement is dropped so the downstream floor-Z
        // snap stays the sole vertical authority. No-op when the gate is
        // off or no static BSP is near (`resolve_static_bsp_pushout` →
        // None), so Tier-1 behaviour is preserved.
        let lateral_clamped = if USE_STATIC_BSP {
            let global = pose.global_coords();
            let tx = global.x + lateral_clamped.x;
            let ty = global.y + lateral_clamped.y;
            let tz = global.z;
            let r = holtburger_world::spatial::PLAYER_CAPSULE_RADIUS;
            let h = holtburger_world::spatial::PLAYER_CAPSULE_HEIGHT;
            // ACE two-sphere cylinder: low at feet+radius, high at head−radius.
            let low = Vector3::new(tx, ty, tz + r);
            let high = Vector3::new(tx, ty, tz + (h - r).max(r));
            match world
                .scene
                .resolve_static_bsp_pushout(&pose, &[low, high], r, 2)
            {
                Some(disp) => Vector3::new(
                    lateral_clamped.x + disp.x,
                    lateral_clamped.y + disp.y,
                    lateral_clamped.z,
                ),
                None => lateral_clamped,
            }
        } else {
            lateral_clamped
        };
        // Entity collision pass. Mirrors ACE's
        // `PhysicsObj.find_object_collisions`
        // (`Source/ACE.Server/Physics/PhysicsObj.cs:~410`), which
        // tests the moving object against every nearby world object
        // and branches on `PhysicsState::HAS_PHYSICS_BSP` to pick
        // BSP-polygon vs cylsphere collision. Both arms are live
        // (COL-03): the BSP arm engages when the entity carries the
        // flag AND its SetupModel physics polygons are resident
        // (`WorldState::entity_physics_bsp`); everything else takes
        // the cylsphere bounds.
        //
        // Filtering rules (caller-side, before reaching the math):
        //   - Skip the local player itself.
        //   - Skip `!Entity::is_collidable()` (entities with
        //     `ETHEREAL` like open doors, or `IGNORE_COLLISIONS`).
        //   - Spatial pre-filter: only consider entities within
        //     `lateral.length() + (combined radii)` so we don't pay
        //     the swept-circle math for entities we can't possibly
        //     reach this tick.
        //
        // Per-entity radius: looked up from the SetupModel
        // cyl-sphere cache (`WorldState::setup_radii`, populated
        // wasm-side by the SetupModel loader). Misses fall back to
        // the player capsule radius — a reasonable default for
        // humanoid-scale entities whose SetupModel hasn't been
        // loaded yet. Mirrors ACE's `PhysicsObj.GetPhysicsRadius` at
        // `Source/ACE.Server/Physics/PhysicsObj.cs:~590`.
        // A7-R6 (2026-06-12): resolve deferred ethereal expiries — an
        // entity whose solidify was deferred while the player overlapped
        // it (apply_set_state_update, retail set_ethereal(0) defer)
        // solidifies the moment the player steps clear, mirroring
        // retail's transient-0x100 per-frame re-check
        // (acclient.c:317832-317866). Runs against the LOCAL working
        // pose (the freshest player position). Flag off: no entity ever
        // has the pending bit, so this is a no-op scan.
        if holtburger_world::entity::USE_ETHEREAL_RECHECK {
            let player_global = pose.global_coords();
            let pending: Vec<_> = world
                .entities
                .iter()
                .filter(|e| e.ethereal_recheck_pending)
                .map(|e| {
                    let g = e.position.global_coords();
                    (e.guid, (g.x, g.y), world.entity_collision_radius(e))
                })
                .collect();
            for (guid, center, radius) in pending {
                let overlapping = holtburger_world::spatial::spheres_overlap_xy(
                    (player_global.x, player_global.y),
                    holtburger_world::spatial::PLAYER_CAPSULE_RADIUS,
                    center,
                    radius,
                );
                if let Some(entity) = world.entities.get_mut(guid) {
                    entity.resolve_ethereal_recheck(overlapping);
                }
            }
        }
        let lateral_clamped = {
            let self_guid = world.player.guid;
            let player_global = pose.global_coords();
            let player_radius = holtburger_world::spatial::PLAYER_CAPSULE_RADIUS;
            // Conservative pre-filter radius — assume the largest
            // reasonable entity is ~2m wide (a small giant) so we
            // don't miss large creatures. Tighter pre-filter would
            // need to inspect each entity's resolved radius first,
            // which is the work we're trying to avoid for far-away
            // candidates.
            let prefilter_dist = lateral_clamped.length() + player_radius + 2.0;
            let prefilter_sq = prefilter_dist * prefilter_dist;
            let colliders: Vec<_> = world
                .entities
                .iter()
                .filter(|e| {
                    e.guid != self_guid
                        && e.is_collidable()
                        && !(SKIP_PARENTED_ENTITY_COLLISION && e.physics_parent_id.is_some())
                })
                .filter_map(|e| {
                    let g = e.position.global_coords();
                    let dx = g.x - player_global.x;
                    let dy = g.y - player_global.y;
                    let d2 = dx * dx + dy * dy;
                    let bsp = world.entity_physics_bsp(e);
                    // Widen by the geometry bound: the origin is a door's
                    // hinge (doors F7, same rule as transition.rs's gather).
                    let reach = prefilter_dist + bsp.as_ref().map_or(0.0, |b| b.geometry.bound_radius);
                    if d2 >= prefilter_sq && d2 >= reach * reach {
                        return None;
                    }
                    Some(holtburger_world::spatial::EntityCollider {
                        center_xy: (g.x, g.y),
                        radius: world.entity_collision_radius(e),
                        has_physics_bsp: e.has_physics_bsp(),
                        bsp,
                    })
                })
                .collect();
            if colliders.is_empty() {
                lateral_clamped
            } else {
                holtburger_world::spatial::clamp_delta_against_entities(
                    &colliders,
                    &pose,
                    lateral_clamped,
                    player_radius,
                )
            }
        };
        // Physics deep-dive 2026-06-01 (gap 3) — step-UP. When the
        // lateral clamp shortened the requested move (a wall/riser
        // blocked us) and we're grounded, probe the floor at the
        // *intended* (un-clamped) destination. If a walkable floor
        // sits there within `PLAYER_STEP_UP_HEIGHT` of the feet, climb
        // onto it (raise Z) and take the full lateral move instead of
        // stopping dead — retail's `Transition.StepUp`
        // (`Transition.cs:746-777`, capped at `ObjectInfo.StepUpHeight`).
        // Risers taller than the step-up height stay blocked.
        //
        // Skipped while airborne (climbing is a ground action; the
        // jump/fall arc owns Z), while the indoor cell is unbaked (no
        // floor source), and when the gate is off.
        if USE_STEP_UP_DOWN
            && !world.player.is_airborne
            && !indoor_unbaked
            && lateral.length_squared() > 1e-10
        {
            // "Blocked": the clamp removed a meaningful slice of the
            // requested lateral travel. A tiny shortfall is just the
            // slide/backoff jitter, not a wall, so require a clear gap
            // (10% of the requested length, floor 1 cm) before we
            // treat it as a step-up candidate.
            let requested_len = lateral.length();
            let clamped_len = lateral_clamped.length();
            let blocked_gap = requested_len - clamped_len;
            let blocked = blocked_gap > (requested_len * 0.1).max(0.01);
            if blocked {
                // Intended (un-clamped) destination pose for the floor
                // probe — where the player WANTED to be this tick.
                let intended = holtburger_common::position::WorldPosition {
                    landblock_id: pose.landblock_id,
                    coords: Vector3::new(
                        // `pose.coords` is still THIS tick's start position
                        // here (lateral_clamped/lateral are only applied to
                        // it below), so the un-clamped intended destination
                        // is start + the full requested lateral move. The
                        // earlier `- lateral_clamped` terms wrongly probed
                        // start + the *blocked* portion instead.
                        pose.coords.x + lateral.x,
                        pose.coords.y + lateral.y,
                        pose.coords.z,
                    ),
                    rotation: pose.rotation,
                };
                let dest_global = intended.global_coords();
                let feet_z = pose.coords.z;
                // Floor at the intended destination, indoor vs outdoor.
                let dest_floor_z: Option<f32> = if intended.is_indoors() {
                    let cell_id = world.scene.current_cell(&intended);
                    let triangles = world.scene.cell_triangles(cell_id);
                    let cell_aabb = world.scene.cell_aabb(cell_id);
                    // Cap the floor query a step-up above the feet so a
                    // distant high floor (e.g. an upper landing reached
                    // by a separate ramp) doesn't masquerade as a step.
                    let ceiling = feet_z + player_step_up_height(world);
                    if !triangles.is_empty() {
                        holtburger_world::spatial::highest_floor_z_under(
                            triangles,
                            dest_global.x,
                            dest_global.y,
                            ceiling,
                        )
                    } else {
                        // No triangles yet — the AABB floor is the only
                        // source, and it's flat, so there's no riser to
                        // step onto. Leave step-up to the per-poly path.
                        let _ = cell_aabb;
                        None
                    }
                } else {
                    world.terrain_height_at(dest_global.x, dest_global.y)
                };
                if let Some(new_feet_z) = holtburger_world::spatial::step_up_decision(
                    blocked,
                    feet_z,
                    dest_floor_z,
                    player_step_up_height(world),
                ) {
                    // Climb: take the full intended lateral move and
                    // raise the feet onto the riser top. The floor-Z
                    // snap below keeps us seated once we're up there.
                    pose.coords.x = intended.coords.x;
                    pose.coords.y = intended.coords.y;
                    pose.coords.z = new_feet_z;
                } else {
                    // Step-up REFUSED (riser too tall). edge_slide
                    // Stage-1: instead of stopping dead at the clamped
                    // delta, slide the blocked residual along the wall
                    // tangent — gated on the player's `AllowEdgeSlide`
                    // flag and the availability of the wall normal the
                    // clamp surfaced. Mirrors retail
                    // `SpherePath.StepUpSlide` → `Sphere.SlideSphere`
                    // no-contact-plane branch (removes the into-wall
                    // component). See [`USE_EDGE_SLIDE`].
                    let slid = edge_slide_refused_step_up(
                        lateral,
                        lateral_clamped,
                        cell_wall_normal,
                        // Cliff_slide Stage-2 `N_last` (DEFAULT-OFF behind
                        // `USE_CLIFF_SLIDE`): the wall normal carried from
                        // the PRIOR slice. The InitLastKnownContactPlane
                        // equivalent below stamps this slice's `N_new`
                        // into the carrier AFTER this consume, so the
                        // NEXT slice sees the current wall as its
                        // `N_last`.
                        world.player.last_known_wall_normal,
                        world.player.allow_edge_slide,
                    );
                    pose.coords.x += slid.x;
                    pose.coords.y += slid.y;
                }
            } else {
                pose.coords.x += lateral_clamped.x;
                pose.coords.y += lateral_clamped.y;
            }
        } else {
            pose.coords.x += lateral_clamped.x;
            pose.coords.y += lateral_clamped.y;
        }
        // Cliff_slide Stage-2 — InitLastKnownContactPlane equivalent
        // (retail `Transition.InitLastKnownContactPlane` /
        // `acclient.c:312005`). The lateral clamp + edge_slide path above
        // has finished CONSUMING this slice's `N_last`
        // (`world.player.last_known_wall_normal` as it was on entry), so
        // now stamp THIS slice's surfaced wall normal `N_new`
        // (`cell_wall_normal`) into the carrier — the NEXT slice will see
        // the current wall as its `N_last` and can cross it with its own
        // new wall for the seam-skid. Only updated when a wall was
        // actually hit this slice (`cell_wall_normal == Some`); a slice
        // with no wall leaves the prior tracked plane intact so a brief
        // gap between two wall segments still wedges correctly. The
        // carrier is invalidated to `None` on touchdown
        // (`PlayerState::land`) and on any server reposition
        // (`update_player_position`). This stamp runs regardless of
        // `USE_CLIFF_SLIDE` (cheap, keeps the carrier valid for when the
        // flag flips on); the carrier is only READ inside
        // `edge_slide_refused_step_up` under the flag.
        if let Some(n_new) = cell_wall_normal {
            world.player.last_known_wall_normal = Some(n_new);
        }
        // TODO (physics deep-dive 2026-06-01, gap 3 follow-up):
        // edge_slide / cliff_slide — STATUS.
        //
        // Stage-1 SHIPPED (gated behind [`USE_EDGE_SLIDE`], default-on):
        // when an indoor step-up is REFUSED (riser too tall) the blocked
        // residual is slid along the wall tangent via
        // [`edge_slide_refused_step_up`] instead of stopping dead,
        // consulting the hydrated `AllowEdgeSlide` flag
        // (`PlayerState::allow_edge_slide`, from
        // `PhysicsState::EDGE_SLIDE` / `object.rs:78`). This is the
        // single-plane case of retail's `Transition.EdgeSlide` →
        // `SpherePath.StepUpSlide` → `Sphere.SlideSphere`
        // (`Physics/{Transition,SpherePath,Sphere}.cs`), whose
        // no-contact-plane branch removes the into-wall component
        // exactly as our wall clamp's own single-iteration slide does.
        //
        // Stage-2 cliff_slide cross-product skid SHIPPED (gated behind
        // [`USE_CLIFF_SLIDE`], ships ON):
        //   - The retail `cliff_slide` cross-product skid
        //     (`N_new × N_last`, `Transition.CliffSlide`
        //     `Physics/Transition.cs:242-266`) that slides along the
        //     seam where two non-coplanar walls meet is implemented in
        //     [`holtburger_world::spatial::cliff_slide_residual_along_seam`]
        //     and wired into [`edge_slide_refused_step_up`]. It needs a
        //     SECOND `last_known_contact_plane`, which this solver now
        //     carries across integration slices via
        //     `world.player.last_known_wall_normal` (stamped just above —
        //     the InitLastKnownContactPlane equivalent — and invalidated
        //     on touchdown / server reposition). With the flag OFF the
        //     Stage-1 single-plane slide is unchanged; with it ON a
        //     refused step-up against a fresh wall, while a prior
        //     non-coplanar wall is still tracked, rides the seam instead
        //     of stopping at the first wall.
        //
        // Stage-2 STILL DEFERRED (needs the full CTransition substep
        // backup-pose machinery — explicitly NOT part of this Stage-2):
        //   - The walkable-edge `precipice_slide` + `step_down` re-entry
        //     and `save/restore_check_pos` backup-pose machinery
        //     (`Transition.EdgeSlide` walkable branch,
        //     `Physics/Transition.cs:282-319`). Faking these in the
        //     single-pass solver would diverge from ACE's server
        //     reconciliation and risk the indoor-rubberband class the
        //     pre-bake gate guards against — so the outdoor walk-off a
        //     non-walkable cliff edge still uses the abrupt
        //     LEDGE_FALL_THRESHOLD_M / step-down path below.
        //
        // The outdoor building clamp does not expose a wall normal yet,
        // so both Stage-1 edge_slide AND Stage-2 cliff_slide are
        // indoor-only this pass.
        //
        // Pre-bake gate: zero Z delta when the indoor cell is
        // unbaked, same rationale as the lateral zero above —
        // sending an uncorrected Z drift would let ACE force-
        // reposition us back to spawn.
        //
        // Airborne integration. When `world.player.is_airborne`,
        // the player is in mid-jump or mid-fall: integrate gravity
        // into the vertical velocity and add the displacement to
        // pose.z. Mirrors ACE's airborne `UpdatePhysicsInternal`.
        // While airborne the per-tick floor snap below treats the
        // floor as a *landing trigger* rather than a clamp, so the
        // jump arc plays out cleanly.
        //
        // Physics deep-dive 2026-06-01 (gap 7): 2nd-order integration.
        // Gravity is carried as an acceleration (`az = -9.8`,
        // consistent with ACE `calc_acceleration` setting
        // `Acceleration.z = -9.8` under the GRAVITY state flag,
        // `PhysicsObj.cs:2079-2080`). The position uses the OLD
        // velocity plus the half-step `0.5 * az * q^2`, THEN the
        // velocity is updated by `az * q` — matching ACE's
        // `movement = Acceleration*0.5*q*q + Velocity*q;
        // Velocity += Acceleration*q` (`PhysicsObj.cs:1854-1858`).
        // This restores the missing `0.5*a*t^2` term the old
        // first-order symplectic-Euler step dropped.
        //
        // `9.8 m/s²` matches ACE's `MovementSystem.GetJumpHeight`
        // kinematic (`v = sqrt(h * 19.6)` ⇒ `g = 9.8`).
        if !indoor_unbaked {
            if world.player.is_airborne {
                // Acceleration-carried gravity (downward).
                let az = -9.8_f32;
                let v_old = world.player.vertical_velocity;
                // Position from OLD velocity + half-step.
                pose.coords.z += v_old * dt_s + 0.5 * az * dt_s * dt_s;
                // Then advance velocity by a*q.
                let v_new = v_old + az * dt_s;
                // Terminal-velocity clamp (gap 1 / gap 7): bound the
                // total velocity magnitude to MAX_VELOCITY so a long
                // fall does not accelerate unbounded. Mirrors ACE's
                // per-quantum clamp inside `UpdatePhysicsInternal`
                // (`Velocity = Normalize(Velocity) * MaxVelocity`,
                // `PhysicsObj.cs:1843-1846`). Retail clamps the WHOLE
                // velocity vector, so we scale the airborne planar
                // store and the vertical velocity by the same factor
                // — keeping the resulting magnitude exactly
                // MAX_VELOCITY and the direction unchanged.
                let mut vx = world.player.current_planar_velocity.x;
                let mut vy = world.player.current_planar_velocity.y;
                let mut vz = v_new;
                let speed_sq = vx * vx + vy * vy + vz * vz;
                if speed_sq > MAX_VELOCITY * MAX_VELOCITY {
                    let scale = MAX_VELOCITY / speed_sq.sqrt();
                    vx *= scale;
                    vy *= scale;
                    vz *= scale;
                    world.player.current_planar_velocity.x = vx;
                    world.player.current_planar_velocity.y = vy;
                }
                world.player.vertical_velocity = vz;
                // Fell-through-world failsafe (2026-07-01). A cell-transit
                // bug can leave the mover airborne with a STALE indoor cell
                // id (the Holtburg building walk-out catapult): with
                // `pose.is_indoors()` stuck true, neither the indoor
                // cell-AABB snap nor the outdoor terrain landing arm below
                // ever engages, so the fall never ends — and the cascade is
                // unrecoverable in-game because ACE refuses every teleport
                // while the client reports airborne ("You're in the air!").
                // After a freefall longer than any legitimate drop (~4 s
                // worst case in retail; we require 6 s) AND a depth well
                // below the outdoor terrain at the mover's global XY,
                // re-seat the pose on the terrain floor: clear the stale
                // indoor cell to the outdoor bucket, rebucket across
                // landblock bounds, snap z, and land().
                const FELL_THROUGH_MIN_AIRBORNE_SECS: f32 = 6.0;
                const FELL_THROUGH_TERRAIN_MARGIN: f32 = 50.0;
                world.player.airborne_secs += dt_s;
                if world.player.airborne_secs >= FELL_THROUGH_MIN_AIRBORNE_SECS {
                    let global = pose.global_coords();
                    if let Some(tz) = world.terrain_height_at(global.x, global.y) {
                        if pose.coords.z < tz - FELL_THROUGH_TERRAIN_MARGIN {
                            log::warn!(
                                "[fell-through-failsafe] airborne {:.1}s at z={:.1} (terrain {:.1}) cell 0x{:08X} — re-seating on terrain",
                                world.player.airborne_secs,
                                pose.coords.z,
                                tz,
                                pose.landblock_id.0,
                            );
                            pose.landblock_id =
                                Guid((pose.landblock_id.0 & 0xFFFF_0000) | 0x0001);
                            pose.coords.z = tz + 0.005;
                            pose = pose
                                .rebucket_outdoor_landblock()
                                .normalize_outdoor_cell();
                            world.player.land();
                        }
                    }
                }
            } else {
                pose.coords.z += raw_delta.z;
                world.player.airborne_secs = 0.0;
            }
        }
        // Floor-Z snap. Two paths:
        //   - Outdoor: bilinear-interp the cached 9×9 terrain
        //     heightmap. Without this the integrator's Z stays at the
        //     teleport-landing value (vz==0 for forward locomotion),
        //     ACE's FastTick (Player_Tick.cs:154 `IsPKType` gate)
        //     reads the client as floating above ground, applies
        //     gravity → fall damage on landing.
        //   - Indoor:  Phase 6 follow-on — snap to `cell_aabb.min.z`
        //     plus a 5 mm headroom (matches the AC convention; ACE
        //     log shows persisted indoor positions at z=0.005). Also
        //     clamp from above so a long jump doesn't punch through
        //     the cell ceiling. This is a coarser proxy than a
        //     swept-triangle test against `physics_polygons` — for a
        //     ramped floor the player visually pops to the cell's
        //     lowest point, but it's enough to stop the rubberband.
        //
        // The outdoor heightmap cache is pre-populated for the 9-LB
        // spawn neighbourhood at `kind=7 EnteredWorld` (see
        // `SessionHandle::populate_terrain`). When it misses
        // (player wandered past the prefetched window) we preserve
        // the existing Z; ACE will apply false gravity in that
        // narrow band but the typical play loop hits the fast path.
        if !pose.is_indoors() {
            let global = pose.global_coords();
            if let Some(z) = world.terrain_height_at(global.x, global.y) {
                // G-8 / F4-4 follow-on (2026-06-11) — wading-depth contact-
                // plane raise, same USE_WATER_COLLISION gate. ACE's
                // `ObjectInfo.ValidateWalkable` adds `waterDepth` to the
                // contact-plane distance (LandCell.find_env_collisions →
                // get_water_depth), so a 1-3-corner shoreline cell carries a
                // raised floor (nearest vertex water ⇒ +0.45, else +0.1) and
                // the walker WADES instead of strolling along the lakebed.
                // EntirelyWater stays hard-blocked by the arm below (+0.9
                // only matters for the airborne landing plane). `0.0` for dry
                // cells / uncached water grids ⇒ byte-identical default.
                // landdefs-terrain-3 (`?fallbackWaterRetail`, default): retail
                // `validate_walkable` adds `water_depth` to the signed distance
                // (acclient.c:314223-314227) — the walker rests that far BELOW
                // the plane (`water_floor_offset_at` = `-depth`); `=off` keeps
                // the F4-4 raise described above.
                let z = if USE_WATER_COLLISION {
                    z + world.water_floor_offset_at(global.x, global.y)
                } else {
                    z
                };
                if world.player.is_airborne {
                    // Airborne outdoor: snap only on landing (falling
                    // through the terrain plane). The terrain Z is the
                    // canonical floor — when ballistic integration
                    // takes us below it with downward velocity, that's
                    // the touchdown.
                    //
                    // Settle-land (USE_SETTLE_LAND): also touch down when a
                    // non-rising mover is hovering within LAND_SETTLE_EPS
                    // ABOVE the plane — otherwise a vz≈0 airborne latch never
                    // reaches `z <= terrain_z` and slides forever (the
                    // walkable else-arm below snaps z DOWN to the plane and
                    // clears is_airborne). Gate off ⇒ ceiling == `z`,
                    // byte-identical.
                    let settle_ceiling = if USE_SETTLE_LAND {
                        z + LAND_SETTLE_EPS
                    } else {
                        z
                    };
                    if world.player.vertical_velocity <= 0.0 && pose.coords.z <= settle_ceiling {
                        // A7-R3: landing allowance — refuse near-vertical
                        // perches (N.z < LANDING_Z), keep falling and slide
                        // the slice's lateral along the face tangent.
                        let landing_normal = if USE_LANDING_WALKABLE {
                            world.terrain_normal_at(global.x, global.y)
                        } else {
                            None
                        };
                        if USE_LANDING_WALKABLE
                            && !holtburger_world::spatial::landing_allows_touchdown(
                                landing_normal.map(|n| n.z),
                                holtburger_world::spatial::collision::physics_globals::LANDING_Z,
                            )
                        {
                            if let Some(normal) = landing_normal {
                                let lateral = Vector3 {
                                    x: pose.coords.x - entry_local_xy.0,
                                    y: pose.coords.y - entry_local_xy.1,
                                    z: 0.0,
                                };
                                let slid =
                                    holtburger_world::spatial::slide_residual_along_wall_tangent(
                                        lateral, normal,
                                    );
                                pose.coords.x = entry_local_xy.0 + slid.x;
                                pose.coords.y = entry_local_xy.1 + slid.y;
                            }
                        } else {
                            pose.coords.z = z;
                            world.player.land();
                        }
                    }
                } else if USE_WATER_COLLISION && world.is_entirely_water_cell_at(global.x, global.y)
                {
                    // F4-4 (bughunt 2026-06-09) — fully-water cell ahead. Retail
                    // collides on EntirelyWater land cells for walkers (ACE
                    // LandCell.FindEnvCollisions => Collided); our snap put the
                    // feet on the lakebed, letting the player stroll across the
                    // ocean floor under the rendered water plane. Refuse the
                    // step: revert the lateral advance to the slice-entry XY
                    // (stop at the shoreline) and skip the snap, same mechanism
                    // as the cliff refusal below. (Wading-depth for partially-
                    // water cells is a documented follow-on.)
                    pose.coords.x = entry_local_xy.0;
                    pose.coords.y = entry_local_xy.1;
                } else if USE_TERRAIN_WALKABLE_GATE
                    && z > pose.coords.z
                    && world
                        .terrain_normal_at(global.x, global.y)
                        .map(|n| n.z < holtburger_world::spatial::FLOOR_Z)
                        .unwrap_or(false)
                {
                    // F4-2 (bughunt 2026-06-09) — non-walkable uphill face.
                    // Retail/ACE refuse a contact plane steeper than FloorZ
                    // (~48.4°) and never let it become walkable; our snap
                    // raised Z onto ANY rise, so cliffs were climbable at full
                    // run speed. Refuse the climb: no height is ever gained
                    // onto the face. Walking ALONG the base is unaffected (its
                    // destination terrain is walkable, so this arm isn't
                    // taken).
                    //
                    // G-6 / F4-2 follow-on (2026-06-11) — slide-along-contour.
                    // Instead of the original hard stop at the slice-entry XY,
                    // project the refused lateral onto the slope contour
                    // ([`terrain_contour_slide`], the edge_slide tangent
                    // reused) and take the slid step IF its destination passes
                    // the same gates (not a too-steep uphill face, not a
                    // blocked water cell) — an oblique run at a cliff skids
                    // along the base like retail instead of sticking. Head-on
                    // approaches (negligible tangent) and refused slid
                    // destinations keep the hard stop. Same
                    // USE_TERRAIN_WALKABLE_GATE flag — this branch only runs
                    // with the gate on.
                    let mut slid = false;
                    if let Some(slide) = world.terrain_normal_at(global.x, global.y).and_then(|n| {
                        terrain_contour_slide(
                            Vector3 {
                                x: pose.coords.x - entry_local_xy.0,
                                y: pose.coords.y - entry_local_xy.1,
                                z: 0.0,
                            },
                            n,
                        )
                    }) {
                        // Local deltas equal global deltas (the landblock
                        // offset is a pure translation).
                        let cand_local = (entry_local_xy.0 + slide.x, entry_local_xy.1 + slide.y);
                        let cand_global = (
                            global.x + (cand_local.0 - pose.coords.x),
                            global.y + (cand_local.1 - pose.coords.y),
                        );
                        let water_blocked = USE_WATER_COLLISION
                            && world.is_entirely_water_cell_at(cand_global.0, cand_global.1);
                        if !water_blocked
                            && let Some(cand_z) =
                                world.terrain_height_at(cand_global.0, cand_global.1)
                        {
                            let cand_steep_uphill = cand_z > pose.coords.z
                                && world
                                    .terrain_normal_at(cand_global.0, cand_global.1)
                                    .map(|n| n.z < holtburger_world::spatial::FLOOR_Z)
                                    .unwrap_or(false);
                            // Conservative Z handling: follow the surface only
                            // within the legacy ledge threshold; a bigger Z
                            // delta keeps the entry Z and lets the next tick's
                            // ledge/step logic decide.
                            if !cand_steep_uphill {
                                pose.coords.x = cand_local.0;
                                pose.coords.y = cand_local.1;
                                if (cand_z - pose.coords.z).abs() <= 0.5 {
                                    pose.coords.z = cand_z;
                                }
                                slid = true;
                            }
                        }
                    }
                    if !slid {
                        pose.coords.x = entry_local_xy.0;
                        pose.coords.y = entry_local_xy.1;
                    }
                } else {
                    // Wave 5 Phase 5.1 (movement-animation overhaul,
                    // 2026-05-26): walked-off-ledge detection. When the
                    // grounded player's lateral step takes them onto a
                    // terrain cell whose height is significantly below
                    // their current Z, the prior unconditional snap
                    // (`pose.coords.z = z`) teleported them down to the
                    // new terrain — no fall, no animation, no Z arc.
                    // This is the bug the Wave 1 audit called out: the
                    // deleted airborne tween was the only visual cue
                    // for falling, so a walk-off now produces a
                    // T-pose-into-teleport-down.
                    //
                    // Fix: if the step down exceeds the ledge-fall
                    // threshold (treats a normal slope walk / curb as
                    // not a fall), transition the player to airborne via
                    // [`PlayerState::begin_fall`] and DON'T snap Z this
                    // tick — let the gravity integrator on the next
                    // tick handle the drop. The recv loop's
                    // `was_airborne_pre_tick && !is_airborne` landing
                    // diff above + the new walk-off→airborne diff
                    // below produce the right wire-side motion
                    // emissions (`Falling` → `Land`/`Fallen`).
                    //
                    // Physics deep-dive 2026-06-01 (gap 3) — step-DOWN.
                    // When `USE_STEP_UP_DOWN` is set, the threshold is
                    // the per-object `PLAYER_STEP_DOWN_HEIGHT` (1.5 m
                    // for the human body, from Setup `0x0200_0001`):
                    // drops within it snap the feet down to follow the
                    // surface (curbs, short steps), drops beyond it are
                    // real ledges and fall — mirroring ACE's
                    // `Transition` `StepDown` path capped at
                    // `ObjectInfo.StepDownHeight` (`Transition.cs:855`).
                    //
                    // When the gate is off, fall back to the legacy
                    // `LEDGE_FALL_THRESHOLD_M = 0.5` heuristic. That
                    // value was tuned for AC terrain: the heightmap
                    // resolution is 24 m sample spacing with bilinear
                    // interp, so the largest legitimate single-step
                    // descent is ≈0.5 m for the steepest 26° slope
                    // walking forward at 4 m/s @ 60 Hz. Outdoor cliff
                    // edges in Holtburg surrounds typically drop 2-10 m,
                    // so either threshold flags a genuine ledge.
                    const LEDGE_FALL_THRESHOLD_M: f32 = 0.5;
                    if USE_STEP_UP_DOWN {
                        // Physics deep-dive 2026-06-02 (precipice_slide
                        // re-entry) — save the pre-descent pose before
                        // the step-down walkability check so a non-walkable
                        // landing can later be restored and re-attempted
                        // as a precipice slide (CTransition::save_check_pos,
                        // acclient.c:312499-312501). Flag-gated default-off:
                        // when off, nothing is written and the solver is
                        // byte-identical.
                        if USE_PRECIPICE_SLIDE_REENTRY {
                            world.player.backup_pose_for_step_down = Some(pose);
                        }
                        // A7-R2: walkable acceptance — the destination
                        // terrain normal gates the snap (steep downhill
                        // face => Fall). Flag off: height-only decision.
                        let step_down_outcome = if USE_WALKABLE_STEP_DOWN {
                            holtburger_world::spatial::step_down_resolve(
                                pose.coords.z,
                                z,
                                world.terrain_normal_at(global.x, global.y).map(|n| n.z),
                                player_step_down_height(world),
                                holtburger_world::spatial::FLOOR_Z,
                            )
                        } else {
                            holtburger_world::spatial::step_down_decision(
                                pose.coords.z,
                                z,
                                player_step_down_height(world),
                            )
                        };
                        match step_down_outcome {
                            holtburger_world::spatial::StepDownOutcome::Snap(snap_z) => {
                                pose.coords.z = snap_z;
                                // Walkable step-down resolved — clear the
                                // backup pose (no re-entry needed).
                                if USE_PRECIPICE_SLIDE_REENTRY {
                                    world.player.backup_pose_for_step_down = None;
                                }
                            }
                            holtburger_world::spatial::StepDownOutcome::Fall => {
                                // A7-R4 (2026-06-12): restore →
                                // precipice-slide re-attempt — the consumer
                                // of the backup pose the stub deferred.
                                // Retail: edge_slide's walkable branch
                                // restores the saved check position and
                                // skids the move along the crossed cliff
                                // lip (acclient.c:312685-312772, 313980).
                                // Accepts ONLY a walkable re-probed
                                // landing; otherwise the legacy fall path
                                // below runs unchanged. Flag off (default)
                                // = byte-identical (backup never saved).
                                let mut precipice_slid = false;
                                if USE_PRECIPICE_SLIDE_REENTRY
                                    && let Some(backup) =
                                        world.player.backup_pose_for_step_down.take()
                                    && let Some((new_x, new_y, snap_z)) =
                                        attempt_precipice_slide(world, &backup, entry_local_xy)
                                {
                                    pose.coords.x = new_x;
                                    pose.coords.y = new_y;
                                    pose.coords.z = snap_z;
                                    precipice_slid = true;
                                }
                                if !precipice_slid {
                                    world.player.begin_fall();
                                    // A3-D3-5: retail leave-ground launch
                                    // velocity (default-off no-op).
                                    stamp_leave_ground_velocity(
                                        world,
                                        heading,
                                        state,
                                        &capabilities,
                                    );
                                    // Leave Z alone — gravity drops us next
                                    // tick. Genuine ledge fall resolved —
                                    // clear the backup pose.
                                    if USE_PRECIPICE_SLIDE_REENTRY {
                                        world.player.backup_pose_for_step_down = None;
                                    }
                                }
                            }
                        }
                    } else if pose.coords.z - z > LEDGE_FALL_THRESHOLD_M {
                        world.player.begin_fall();
                        // A3-D3-5: retail leave-ground launch velocity
                        // (default-off no-op).
                        stamp_leave_ground_velocity(world, heading, state, &capabilities);
                        // Leave Z alone — let the gravity integrator
                        // drop us next tick.
                    } else {
                        pose.coords.z = z;
                    }
                    // Physics deep-dive 2026-06-02 (precipice_slide
                    // re-entry) — clear the backup pose on the legacy
                    // fallback path (when USE_STEP_UP_DOWN is off, nothing
                    // was ever saved, so this is a defensive no-op). Behind
                    // the default-off flag, so byte-identical when off.
                    if USE_PRECIPICE_SLIDE_REENTRY {
                        world.player.backup_pose_for_step_down = None;
                    }
                }
            }
        } else if indoor_unbaked {
            // Pre-bake gate: skip floor-Z snap entirely. Without
            // a baked AABB or triangles there's no source of
            // floor-Z, and any computed snap would either no-op
            // (ok) or use stale data (not ok).
        } else {
            // 2026-05-10 indoor floor-Z: prefer per-polygon raycast
            // (`highest_floor_z_under`) when the cell's
            // `physics_polygons` are loaded — handles stairs and
            // ramps accurately. The cell AABB's `min.z` is the
            // last-resort lower bound (initial seconds after landblock
            // entry, before the lazy physics bake completes; or the XY
            // off the floor footprint) so the player still doesn't
            // fall through the world — but, under
            // `USE_RAMP_FLOOR_SNAP_FIX`, it is never used as an up-snap
            // target (which would pop the player to the cell minimum on
            // a ramp); see the flag doc.
            let cell_id = world.scene.current_cell(&pose);
            let global = pose.global_coords();
            let triangles = world.scene.cell_triangles(cell_id);
            let cell_aabb = world.scene.cell_aabb(cell_id);
            // Pick a generous "ceiling" Z for the floor query so a
            // player jumping or perched on stairs still finds a
            // floor below them. The cell's max.z is a natural cap;
            // when no AABB is registered, use a far-future value so
            // the raycast doesn't artificially exclude high stairs.
            let ceiling_for_floor_query = cell_aabb
                .map(|a| a.max.z + 1.0)
                .unwrap_or(pose.coords.z + 100.0);
            // 2026-06-02 indoor floor-pop fix: a *real* per-poly
            // triangle floor is the only valid up-snap source. On a
            // ramped/multi-level cell `highest_floor_z_under` returns
            // `None` whenever the XY lands in a gap between floor
            // triangles (tread seams, a sparse poly set, an unbaked
            // segment). The pre-fix code `.or_else(|| aabb.min.z)`'d
            // that into the up-snap, collapsing the player to the
            // cell's LOWEST floor (`aabb.min.z` is the whole-cell
            // minimum, not the floor under the player). `aabb.min.z`
            // is now a last-resort *lower bound* only — it can catch a
            // player who has fallen through, but it never pushes the
            // player DOWN to the cell minimum on a ramp.
            let poly_floor_z = if !triangles.is_empty() {
                holtburger_world::spatial::highest_floor_z_under(
                    triangles,
                    global.x,
                    global.y,
                    ceiling_for_floor_query,
                )
            } else {
                None
            };
            // Lower bound used both by the fall-through guard and the
            // ceiling clamp's `floor_min`. With the fix on, the AABB
            // minimum is purely a floor (never an up-snap target);
            // with it off we reproduce the legacy combined-Option.
            let aabb_floor_z = cell_aabb.map(|a| a.min.z);
            if USE_RAMP_FLOOR_SNAP_FIX {
                // Snap to a real per-poly floor. Two grounded directions:
                //   - feet below the floor → snap UP (catch-up / landing).
                //   - feet above the floor → indoor step-DOWN (see F4-1
                //     below).
                if let Some(floor) = poly_floor_z {
                    let snap_z = floor + 0.005; // 5 mm headroom; matches AC
                    if pose.coords.z < snap_z {
                        // A7-R3: an AIRBORNE indoor touchdown tests the
                        // per-poly landing normal; a refused (near-
                        // vertical) face keeps the fall going. Grounded
                        // snap-up (catch-up) is untouched.
                        let refuse_landing = USE_LANDING_WALKABLE
                            && world.player.is_airborne
                            && !holtburger_world::spatial::landing_allows_touchdown(
                                holtburger_world::spatial::floor_normal_under(
                                    triangles,
                                    global.x,
                                    global.y,
                                    ceiling_for_floor_query,
                                )
                                .map(|n| n.z),
                                holtburger_world::spatial::collision::physics_globals::LANDING_Z,
                            );
                        if !refuse_landing {
                            pose.coords.z = snap_z;
                            // Indoor landing: snap-up triggered while
                            // airborne → touchdown. Outdoor analog above
                            // uses `world.player.land()` likewise.
                            if world.player.is_airborne {
                                world.player.land();
                            }
                        }
                    } else if USE_STEP_UP_DOWN
                        && !world.player.is_airborne
                        && pose.coords.z > snap_z
                    {
                        // F4-1 (bughunt 2026-06-09) — indoor descent. The
                        // outdoor branch above runs `step_down_decision` on
                        // every walk-off; this indoor branch was snap-UP-only
                        // (Phase 6 academy-rubberband fix), so a grounded
                        // player walking DOWN a dungeon stair/ramp or off an
                        // indoor ledge kept the highest Z it ever reached and
                        // hovered on air at the old altitude. Retail/ACE
                        // `Transition.StepDown` is cell-agnostic — it runs for
                        // EnvCells exactly as for land cells, capped at
                        // `ObjectInfo.StepDownHeight` (= PLAYER_STEP_DOWN_HEIGHT,
                        // 1.5 m). Mirror it indoors: a drop within step-down
                        // height snaps the feet down to follow the floor
                        // (stairs/ramps/short steps); a deeper drop begins a
                        // fall and lets the gravity integrator take over next
                        // tick, after which the snap-UP arm above catches the
                        // indoor landing. Grounded-only: while airborne the
                        // gravity arc owns Z and the snap-UP arm handles
                        // touchdown.
                        // A7-R2: indoor walkable acceptance from the
                        // per-poly floor normal. Flag off: height-only.
                        let step_down_outcome = if USE_WALKABLE_STEP_DOWN {
                            holtburger_world::spatial::step_down_resolve(
                                pose.coords.z,
                                snap_z,
                                holtburger_world::spatial::floor_normal_under(
                                    triangles,
                                    global.x,
                                    global.y,
                                    ceiling_for_floor_query,
                                )
                                .map(|n| n.z),
                                player_step_down_height(world),
                                holtburger_world::spatial::FLOOR_Z,
                            )
                        } else {
                            holtburger_world::spatial::step_down_decision(
                                pose.coords.z,
                                snap_z,
                                player_step_down_height(world),
                            )
                        };
                        match step_down_outcome {
                            holtburger_world::spatial::StepDownOutcome::Snap(z) => {
                                pose.coords.z = z;
                            }
                            holtburger_world::spatial::StepDownOutcome::Fall => {
                                world.player.begin_fall();
                                // A3-D3-5: retail leave-ground launch
                                // velocity (default-off no-op).
                                stamp_leave_ground_velocity(world, heading, state, &capabilities);
                                // Leave Z alone — gravity drops us next tick.
                            }
                        }
                    }
                }
                // Fall-through guard: `aabb.min.z` is the last-resort
                // *lower bound* only. Never pushes the player DOWN — it
                // only catches a retained Z that has dropped below the
                // entire cell floor (true fall-through), which also
                // covers the bake window where only the AABB is baked.
                if let Some(aabb_min) = aabb_floor_z {
                    let cell_floor = aabb_min + 0.005;
                    if pose.coords.z < cell_floor {
                        pose.coords.z = cell_floor;
                        if world.player.is_airborne {
                            world.player.land();
                        }
                    }
                }
            } else {
                // Legacy: combined per-poly-or-AABB up-snap (pops to the
                // cell minimum when the per-poly query misses).
                let floor_z = poly_floor_z.or(aabb_floor_z);
                if let Some(floor) = floor_z {
                    let snap_z = floor + 0.005; // 5 mm headroom; matches AC
                    if pose.coords.z < snap_z {
                        pose.coords.z = snap_z;
                        if world.player.is_airborne {
                            world.player.land();
                        }
                    }
                }
            }
            // Ceiling clamp — protect against the player being
            // shoved through the ceiling by a tall jump or a server
            // forced reposition. Uses cell AABB max.z; per-poly
            // ceiling raycast is left for a future commit (rare in
            // practice — AC ceilings are usually higher than the
            // player ever reaches in a normal walk).
            if let Some(aabb) = cell_aabb {
                let ceiling_z = aabb.max.z - holtburger_world::spatial::PLAYER_CAPSULE_HEIGHT;
                // `floor_min` keeps the ceiling clamp from shoving the
                // player below the floor. Prefer the real per-poly
                // floor; otherwise the AABB lower bound. Matches the
                // legacy `floor_z.unwrap_or(aabb.min.z + 0.005)` (the
                // raw floor value, no headroom, exactly as before).
                let floor_min = poly_floor_z.or(aabb_floor_z).unwrap_or(aabb.min.z + 0.005);
                if pose.coords.z > ceiling_z {
                    pose.coords.z = ceiling_z.max(floor_min);
                }
            }
        }
        // Phase 2 (Cohere-D, 2026-05-12): apply local rotation
        // prediction so Q/E feels responsive without waiting for the
        // server's UpdateMotion broadcast roundtrip. `omega.z` is the
        // yaw rate (rad/s) from `local_omega_for_state` —
        // `base_turn_right_omega = (0, 0, +1.5)` for Run, scaled by
        // any `turn_speed` override on the MotionState. Server still
        // owns the canonical heading (UpdateMotion overrides this
        // when it arrives); the local update is purely a "show the
        // user something now" prediction. No-op when the player
        // isn't turning (omega.z near zero), matching the existing
        // forward/strafe path that no-ops on zero velocity.
        //
        // This advances the FACING only. While airborne it keeps turning
        // (retail exempts TurnRight/TurnLeft from the contact gate, see
        // the airborne planar branch above), but it must NOT re-aim the
        // frozen world-space launch velocity: `smoothed_planar` was read
        // before this rotation and is applied to position as a world-frame
        // delta, so turning the rig in flight changes where the player
        // looks without curving the locked trajectory.
        let is_server_locked = world.scene.local_server_controlled()
            || self.command_interpreter.as_ref().map_or(false, |i| i.controlled_by_server);
        let smoothed_omega = if is_server_locked {
            world.player.current_turn_omega = 0.0;
            0.0
        } else {
            let target_omega = omega;
            let smoothed = step_rotational_velocity(
                world.player.current_turn_omega,
                target_omega.z,
                PLAYER_ROTATIONAL_ACCELERATION_RAD_PER_SEC_SQ,
                PLAYER_ROTATIONAL_FRICTION,
                PLAYER_ROTATIONAL_SNAP_THRESHOLD_RAD_PER_SEC,
                dt_s,
            );
            world.player.current_turn_omega = smoothed;
            smoothed
        };
        if smoothed_omega.abs() > f32::EPSILON {
            let new_heading = normalize_heading(heading + smoothed_omega * dt_s);
            pose.rotation = Quaternion::from_heading(new_heading);
        }

        // Phase 4 step 3.7 — re-bucket coords if we crossed a 192 m
        // landblock boundary. Without this, the AutonomousPosition
        // packet reports e.g. (94, 200, 94) inside the seeded
        // landblock_id when the player has actually walked into the
        // adjacent landblock — ACE rubber-bands or silently rejects.
        let pose = pose.rebucket_outdoor_landblock();

        // Physics deep-dive 2026-06-02 (retail-interpolate-wire) — step the
        // retail force-position interpolator. No-op unless USE_RETAIL_INTERPOLATE
        // is on (the dispatch early-returns InterpStep::Idle when off, so this is
        // byte-identical by default). When enabled, it eases the local player's
        // pose toward a server-forced target per frame (ACE InterpolationManager
        // + ConstraintManager adjust_offset); the Progressed/Completed outcomes
        // carry the stepped pose, applied here before the runtime write-back.
        let body_id = SpatialBodyId::LocalPlayer(world.player.guid);
        let on_contact = !world.player.is_airborne;
        // Retail interp cap: `fUseAdjustedSpeed_ = 1` (acclient.c:45657)
        // → `get_adjusted_max_speed() * 2.0` (:389227-389241) — a
        // server-driven interpreted RunForward overrides the run-rate
        // base with `forward_speed / current_speed_factor` (FU2/row 32).
        let interp_base = capabilities.resolved_manual_run_speed();
        let max_speed = self
            .movement_managers
            .get(&world.player.guid)
            .and_then(|manager| manager.motion_interp_ref())
            .map(|minterp| minterp.adjusted_max_speed(interp_base))
            .unwrap_or(interp_base)
            * 2.0;
        // Track B1 — the local floor-Z snap above owns the vertical axis
        // while grounded (it just placed the feet on the terrain/cell
        // floor). The force-position interpolator eases the CONTACT-PLANE
        // origin (XY) toward the server target; it must NOT drag Z back to
        // the server-forced height and undo the floor snap (retail re-
        // derives the contact plane after `InterpolateTo`). So when
        // grounded we keep the snapped Z and only adopt the interpolated
        // XY/heading.
        //
        // While AIRBORNE the integrator owns the full pose: `pose` already
        // holds this tick's freshly-integrated ballistic arc. We must NOT
        // step/adopt the force-position interpolator here — its per-frame
        // step reads the STALE start-of-tick `body.pose` (the runtime
        // write-back happens below at `set_local_player_runtime_pose`), and
        // its `!on_contact` early-out (ACE InterpolationManager no-contact
        // path) returns that stale pose verbatim. Adopting it would discard
        // the gravity integration and FREEZE the jump arc for the whole
        // airborne window (the interp also never completes while
        // !on_contact). The installed interpolation stays armed and resumes
        // easing on touchdown. (See the Wave-1 adversarial review finding.)
        let pose = if on_contact {
            let snapped_z = pose.coords.z;
            // Physics-parity 2026-07-03 (dossier A F8): the state-layer
            // wrapper routes a drain-applied velocity into the player's
            // split store via the retail set_velocity entry.
            match world.step_local_force_position(body_id, dt_s, max_speed, on_contact) {
                InterpStep::Progressed { mut pose } | InterpStep::Completed { mut pose } => {
                    pose.coords.z = snapped_z;
                    pose
                }
                _ => pose,
            }
        } else {
            pose
        };

        // A2-P3 (2026-06-12, W3+ S9) — LOCAL sticky step, AFTER interp,
        // BEFORE the runtime write-back (retail chain interp → sticky →
        // constraint, acclient.c:388287-388304). NO contact gate —
        // retail sticky has none (:388519-388601); the airborne arm is
        // safe because sticky reads THIS tick's working `pose`, not the
        // stale `body.pose` (spec S9 §3 L3 step 2; airborne-swing edge
        // flagged for the eye-test list, OPEN Q5). Speed input is the
        // RAW manual run speed (NOT the `* 2.0` interp value) — sticky
        // applies its own `* 5.0` / floor-15 model inside
        // `adjust_offset` (:388569-388579). Z stays with this tick's
        // value (sticky z is zeroed by construction, :388557 — the
        // grounded floor-snap carve-out is preserved).
        let pose = if USE_STICKY_MANAGER {
            let sticky_speed = capabilities.resolved_manual_run_speed();
            match world.scene.step_local_sticky(pose, dt_s, sticky_speed) {
                LocalStickyStep::Stepped(mut stepped) => {
                    stepped.coords.z = pose.coords.z;
                    stepped.rebucket_outdoor_landblock()
                }
                LocalStickyStep::TimedOut => {
                    // Deferred ACE `ClearTarget → cancel_moveto` — these
                    // tails are `&self`; the next `tick()` consumes it.
                    self.sticky_timeout_pending.set(true);
                    pose
                }
                LocalStickyStep::Inactive => pose,
            }
        } else {
            pose
        };

        // Indoor→indoor cell parity (2026-07-18, handoff-6 §3.2): this legacy
        // chain still pins an indoor pose's EnvCell low word (only the
        // entry/exit flips above re-derive it) — but NO re-derive guard is
        // added here because the whole chain is unreachable:
        // `unified_transition_enabled()` is `USE_UNIFIED_TRANSITION ||
        // runtime` (OR-only carrier, const `true`), so every slice returns
        // through `advance_manual_slice_via_transition` at the top of this
        // function (same finding as the fell-through-failsafe re-home,
        // `finish_manual_slice_via_transition`). Both LIVE transition paths
        // re-derive: the faithful marshal (faithful_bridge.rs
        // `scene.current_cell` else-arm) and the approximate pipeline's
        // `step_cell_transit_flips` indoor else-arm (transition.rs — the
        // bridge's indoor pre-bake fallback). If this chain is ever
        // resurrected (const rollback), port the same re-derive before this
        // write-back.
        let _ = world.set_local_player_runtime_pose(pose);
    }

    /// A6-T1/T2 — the local player's per-transition object description +
    /// gate snapshot for the retail pipeline. The flag consts live HERE
    /// (the flag owner); the pure pipeline in
    /// [`holtburger_world::spatial::transition`] receives their values
    /// so its behavior mirrors the legacy chain gate-for-gate.
    /// MoveTo refactor phase C (2026-10-10) — the transition the REMOTE
    /// movers sweep with (`holtburger_world::spatial::remote_transition`):
    /// the local player's gates with every runtime carrier applied, and the
    /// same driver toggles. Retail runs one `CPhysicsObj::transition` for
    /// every mover (acclient.c:320061).
    pub(crate) fn remote_transition_config(
        &self,
        world: &WorldState,
    ) -> holtburger_world::spatial::remote_transition::RemoteTransitionConfig {
        let (_object, mut gates) = Self::transition_profile(world);
        gates.outdoor_static_grounding = self.outdoor_static_grounding_enabled();
        gates.retail_ground = self.retail_ground_enabled();
        gates.world_frame_terrain_plane = self.terrain_plane_frame_enabled();
        gates.airborne_check_contact = self.airborne_check_contact_enabled();
        gates.walkable_landing_ground = self.walkable_landing_ground_enabled();
        holtburger_world::spatial::remote_transition::RemoteTransitionConfig {
            gates,
            faithful: self.faithful_transition_enabled(),
            faithful_outdoor: self.faithful_outdoor_enabled(),
            faithful_stepup: self.faithful_stepup_enabled(),
        }
    }

    pub(crate) fn transition_profile(
        world: &WorldState,
    ) -> (
        holtburger_world::spatial::transition::ObjectInfo,
        holtburger_world::spatial::transition::TransitionGates,
    ) {
        Self::transition_profile_with_body(world, USE_SETUP_PLAYER_BODY)
    }

    /// [`Self::transition_profile`] with the `?setupPlayerBody` carrier
    /// resolved by the caller (`self.setup_player_body_enabled()` at the live
    /// dispatch sites). `setup_body` on + the player's Setup resident ⇒ the
    /// body comes from that Setup (physics-collision-2, see
    /// [`USE_SETUP_PLAYER_BODY`]); otherwise the human `0x02000001`
    /// constants of `ObjectInfo::for_local_player`.
    pub(crate) fn transition_profile_with_body(
        world: &WorldState,
        setup_body: bool,
    ) -> (
        holtburger_world::spatial::transition::ObjectInfo,
        holtburger_world::spatial::transition::TransitionGates,
    ) {
        let step_up = if USE_SETUP_STEP_HEIGHTS {
            world.player.step_up_height
        } else {
            None
        };
        let step_down = if USE_SETUP_STEP_HEIGHTS {
            world.player.step_down_height
        } else {
            None
        };
        let mut object = holtburger_world::spatial::transition::ObjectInfo::for_local_player(
            step_up,
            step_down,
            USE_EDGE_SLIDE && world.player.allow_edge_slide,
            world.player.guid,
        );
        // physics-collision-2: the player's OWN Setup body — spheres ×
        // m_scale (`CPhysicsObj::transition`, acclient.c:320061-320102) and
        // step heights × scale.z (`OBJECTINFO::init`, :314128-314129). An
        // explicit A7-R1 PlayerState step height still wins.
        if setup_body && let Some(body) = world.setup_mover_body(world.player.guid) {
            object.apply_setup_body(&body);
            if let Some(up) = step_up {
                object.step_up_height = up;
            }
            if let Some(down) = step_down {
                object.step_down_height = down;
            }
        }
        // `OBJECTINFO::init` (acclient.c:314118-314143): the mover's weenie
        // ORs in IS_IMPENETRABLE / IS_PLAYER / IS_PK / IS_PKLITE
        // (`ACCWeenieObject::IsImpenetrable` etc., the object-description
        // bitfield 437199-437217). Read by the in-transition object
        // collision's player-vs-player pass-through (`obj_collision.rs`).
        {
            use holtburger_common::properties::ObjectDescriptionFlag as F;
            use holtburger_world::spatial::transition::object_info_state as ois;
            let flags = world
                .entities
                .get(world.player.guid)
                .map(|e| e.flags)
                .unwrap_or(F::PLAYER);
            if flags.contains(F::PLAYER) {
                object.state |= ois::IS_PLAYER;
            }
            if flags.contains(F::FREE_PK_STATUS) {
                object.state |= ois::IS_IMPENETRABLE;
            }
            if flags.contains(F::PLAYER_KILLER) {
                object.state |= ois::IS_PK;
            }
            if flags.contains(F::PK_LITE_STATUS) {
                object.state |= ois::IS_PKLITE;
            }
        }
        let gates = holtburger_world::spatial::transition::TransitionGates {
            step_up_down: USE_STEP_UP_DOWN,
            walkable_step_down: USE_WALKABLE_STEP_DOWN,
            landing_walkable: USE_LANDING_WALKABLE,
            settle_land: USE_SETTLE_LAND,
            water_collision: USE_WATER_COLLISION,
            terrain_walkable_gate: USE_TERRAIN_WALKABLE_GATE,
            local_envcell_entry: USE_LOCAL_ENVCELL_ENTRY,
            ramp_floor_snap_fix: USE_RAMP_FLOOR_SNAP_FIX,
            skip_parented_entities: SKIP_PARENTED_ENTITY_COLLISION,
            walkable_reinsert_probe: USE_WALKABLE_REINSERT_PROBE,
            outdoor_static_grounding: USE_OUTDOOR_STATIC_GROUNDING,
            retail_ground: USE_RETAIL_GROUND,
            world_frame_terrain_plane: USE_WORLD_FRAME_TERRAIN_PLANE,
            airborne_check_contact: USE_AIRBORNE_CHECK_CONTACT,
            walkable_landing_ground: USE_WALKABLE_LANDING_GROUND,
        };
        (object, gates)
    }

    /// Consume the arrival-placement latch (set by `set_player_position_with_sync`
    /// on a teleport `Reset` / force-blip resync). Runs the retail placement
    /// transition (`faithful_find_placement_position`, the port of
    /// `CPhysicsObj::SetPosition`'s `find_placement_position`, acclient.c:313341)
    /// so an arrival that landed the capsule embedded in an env-cell wall is
    /// de-embedded BEFORE the next movement slice sweeps and refuses every step.
    ///
    /// Gated on `faithful_transition_enabled()` (the faithful driver is the only
    /// path the placement port applies to) and INDOOR only — outdoor arrivals use
    /// the existing terrain machinery, so the blast radius stays indoor. When the
    /// begin cell's physics BSP is not yet resident the latch is LEFT SET (the
    /// cell-residency watchdog fetches it; we retry next tick).
    pub(crate) fn consume_pending_arrival_placement(&self, world: &mut WorldState) {
        if !world.player.pending_arrival_placement {
            return;
        }
        // The placement port only applies to the faithful driver path.
        if !self.faithful_transition_enabled() {
            world.player.pending_arrival_placement = false;
            return;
        }
        let Some(pose) = world.local_player_runtime_pose() else {
            // No runtime pose yet — keep the latch and retry next tick.
            return;
        };
        // Outdoor arrivals keep the existing terrain grounding — indoor only.
        if !pose.is_indoors() {
            world.player.pending_arrival_placement = false;
            return;
        }
        // Task-#12 fix 2 (2026-07-20): an arrival pose's cell id is a server
        // claim, not transit continuity — resolve via the arrival resolver
        // (given cell first, then the landblock's true geometric owner; no
        // topological-neighbour walk that can mislabel, retail
        // `CPhysicsObj::AdjustPosition` → `find_visible_child_cell`).
        let begin_cell = world.scene.current_cell_for_arrival(&pose);
        if world.scene.cell_physics_bsp(begin_cell).is_none() {
            // Cell BSP not resident yet — leave the latch set for a later retry.
            return;
        }

        // physics-collision-2: `?setupPlayerBody=off` runtime carrier.
        let (object, mut gates) =
            Self::transition_profile_with_body(world, self.setup_player_body_enabled());
        gates.outdoor_static_grounding = self.outdoor_static_grounding_enabled();
        gates.retail_ground = self.retail_ground_enabled();

        match holtburger_world::spatial::faithful_bridge::faithful_find_placement_position(
            &*world, &pose, &object, &gates,
        ) {
            Some(mut outcome) => {
                // B1 (2026-07-21, the live arrival wedge): adopt the lateral
                // de-embed and ANY upward lift, but discard a downward-only settle.
                // A placement that settled the capsule BELOW the arrival floor
                // leaves the very next movement slice with no ground beneath it —
                // it sweeps, refuses every step, and the bot wedges in place. Clamp
                // the adopted z up to the arrival z so the settle can only lift,
                // never sink.
                //
                // Frame-safety: unlike XY (arrival `pose` is landblock/dungeon
                // frame, `outcome.pose` is landblock-normalized — see FU-11 below),
                // z is a PURE passthrough on BOTH sides — `pose.global_coords()` is
                // z-passthrough on the bridge input and the output marshals
                // `curr.frame.origin.z` verbatim (faithful_bridge.rs:1521,1591-1599),
                // so `pose.coords.z` and `outcome.pose.coords.z` are the same world-z
                // frame and this `max` is a well-defined vertical comparison.
                outcome.pose.coords.z = outcome.pose.coords.z.max(pose.coords.z);
                // FU-11: the placement function reports the TRUE de-embed
                // magnitude (`adjusted_by`, measured arrival-world → settled-world
                // inside the bridge). Do NOT recompute it from
                // `pose.global_coords()` vs `outcome.pose.global_coords()`: the
                // arrival `pose` is CELL-local (server-authored indoor frame) while
                // `outcome.pose` is landblock-local (normalized), so that diff would
                // report the ~120 m frame correction, not the ~0.9 m de-embed.
                let dist = outcome.adjusted_by;
                // Apply the adjusted pose via the runtime-body path WITHOUT
                // emitting a network/authoritative event (same write-back the
                // transition tail uses).
                let _ = world.set_local_player_runtime_pose(outcome.pose);
                if gates.retail_ground {
                    world.player.last_contact_plane = outcome.contact_plane;
                }
                if outcome.grounded {
                    world.player.land();
                } else {
                    world.player.begin_fall();
                }
                world.player.pending_arrival_placement = false;
                crate::arrival_placement_diag::note_engaged();
                // NOTE: warn! is deliberate here (not info!) — the wasm console
                // logger caps at Warn (apps/holtburger-web/src/lib.rs
                // ConsoleWarnLogger), so an info! line is invisible in the
                // browser. This success line fires at most once per teleport
                // arrival (not per-frame → not spammy) and is the soak-11 §5.1
                // observability item: it makes the arrival-placement latch
                // live-verifiable.
                log::warn!(
                    "[arrival-placement] adjusted pose by {:.2}m cell 0x{:08X} grounded={}",
                    dist,
                    outcome.pose.landblock_id.0,
                    outcome.grounded,
                );
            }
            None => {
                // Residency present but the placement search found no valid pose
                // — keep the pose as-is and clear the latch (no retry loop).
                world.player.pending_arrival_placement = false;
                crate::arrival_placement_diag::note_failed();
                log::warn!(
                    "[arrival-placement] placement search failed cell 0x{:08X} (pose kept)",
                    begin_cell,
                );
            }
        }
    }

    /// Belt-and-braces stale-null-cell watchdog (2026-07-21, live death-
    /// respawn paralysis follow-up). `handlers/player.rs`'s `body_cell_null`
    /// backstop (holtburger-world) heals the runtime body the moment the
    /// NEXT accepted self `UpdatePosition` arrives — this is the tick-level
    /// safety net for the case where that follow-up echo never comes (or is
    /// delayed). Checks the RAW (pre-heal) runtime body cell every tick:
    /// `Guid::NULL`, or the body missing outright (the actual mechanism a
    /// NULL-landblock reconcile produces — see
    /// `reconcile_authoritative_body_with_remote`,
    /// holtburger-world/src/state/mutations.rs:90-93 — it RETIRES the body,
    /// it doesn't merely null its cell). Deliberately does NOT read through
    /// `local_player_runtime_pose`'s own healed view for the STUCK check —
    /// that read chokepoint (state/mutations.rs ~212-259) already surfaces a
    /// non-null cell to callers without ever writing it back to `body.pose`
    /// or recreating a missing body, which is exactly the silent-forever
    /// state this watchdog exists to close out.
    ///
    /// Once the raw cell has read NULL/missing for more than
    /// [`CELL_NULL_STALE_TIMEOUT`] with no intervening healthy tick, force-
    /// adopt the healed pose from that SAME read-chokepoint fallback chain
    /// (`body.authoritative_pose`, else the entity's authoritative
    /// position — the two sources `runtime_pose_for_guid` already falls
    /// back through) via `AuthoritativeBodySync::Reset`. `Reset` both hard-
    /// snaps (recreating the body if it was retired — `reconcile_
    /// authoritative_body_with_remote` seeds a fresh `SpatialBody` at the
    /// given pose when none exists) and latches `pending_arrival_placement`
    /// (`set_player_position_with_sync`'s Reset/ForceBlip arm), so the
    /// normal placement pipeline re-runs on the very next tick via
    /// [`Self::consume_pending_arrival_placement`] above.
    fn reconcile_stale_null_cell(&mut self, world: &mut WorldState, now: Instant) {
        let guid = world.player.guid;
        if guid == Guid::NULL {
            self.cell_null_since = None;
            return;
        }

        let cell_is_null = match world.runtime_body_id_for_guid(guid) {
            Some(body_id) => match world.scene.body(body_id) {
                Some(body) => body.pose.landblock_id == Guid::NULL,
                None => true,
            },
            // §D2 (cosmetic/inert, 2026-07-21): for the local-player watchdog
            // this arm is UNREACHABLE — past the `Guid::NULL` early return the
            // guid is non-null, and `runtime_body_id_for_guid`
            // (`authoritative_body_id_for_guid`) derives the id straight from the
            // guid without consulting scene residency, so it always returns
            // `Some(LocalPlayer(guid))`. A RETIRED body
            // (`reconcile_authoritative_body_with_remote`) therefore surfaces via
            // the INNER `scene.body() => None` arm, not here. `true` (over the
            // prior `false`) simply keeps this arm CONSISTENT with that
            // missing-body arm; even were it reachable, the timeout + healed-pose
            // fallback (`local_player_runtime_pose`) still gate any force-adopt.
            // NOT the arrival-wedge fix.
            None => true,
        };

        if !cell_is_null {
            self.cell_null_since = None;
            return;
        }

        let stuck_since = *self.cell_null_since.get_or_insert(now);
        if now.saturating_duration_since(stuck_since) < CELL_NULL_STALE_TIMEOUT {
            return;
        }

        // Past the timeout: only force-adopt when a healed (non-null) cell
        // is actually available via the fallback chain — otherwise there is
        // nothing yet to adopt and we keep waiting (timer stays armed at
        // `stuck_since`, so this does not reset the clock on every tick).
        let Some(healed_pose) = world.local_player_runtime_pose() else {
            return;
        };
        if healed_pose.landblock_id == Guid::NULL {
            return;
        }

        log::warn!(
            "[stale-null-cell] runtime body cell NULL/missing for >{:?}; force-adopting healed cell 0x{:08X}",
            CELL_NULL_STALE_TIMEOUT,
            healed_pose.landblock_id.0,
        );
        let _ = world.set_player_position_with_sync(healed_pose, AuthoritativeBodySync::Reset);
        self.cell_null_since = None;
    }

    /// A6-T1/T2 — ONE manual-drive slice through the retail transition
    /// pipeline. The SHARED driver for both consumers (which is what
    /// makes the T1↔T2 equivalence structural):
    ///   - T1: [`Self::advance_local_pose_for_manual_drive_slice`]'s
    ///     gate-on swap (the legacy handle path).
    ///   - T2: the canonical spine's `simulation.tick` manual arm
    ///     (`client/simulation.rs`), which excludes the local body from
    ///     `SpatialPhysics::solve` and calls this instead.
    ///
    /// Velocity contract: the interpreted-pipeline source
    /// ([`interpreted_velocity_for_state`] — the same Stage-1 branch the
    /// legacy P1 chain uses under `USE_INTERPRETED_VELOCITY = true`,
    /// spec S7 §3 Stage C.1 / OQ2) with the StandingLongJump root and
    /// the airborne frozen-launch-velocity rule. Velocity integration
    /// (incl. the gravity arc) stays OUTSIDE the pipeline — retail
    /// integrates velocity in `update_object` BEFORE `transition()`
    /// consumes only old→new pose (acclient.c:320061).
    ///
    /// Returns `false` when no manual drive is active / prerequisites
    /// are missing (caller falls through; nothing was advanced).
    pub(crate) fn advance_manual_slice_via_transition(
        &self,
        world: &mut WorldState,
        dt: Duration,
    ) -> bool {
        let Some(active) = self.active_drive else {
            return false;
        };
        let ActiveDriveIntent::Manual(state) = active.intent else {
            return false;
        };
        let Some(pose) = world.local_player_runtime_pose() else {
            return false;
        };
        let heading = pose.rotation.to_heading();
        let Ok(capabilities) = world.resolve_self_movement_capabilities() else {
            return false;
        };
        let dt_s = dt.as_secs_f32();
        // SLOW-RUN detector: the HELD keys (the interpreter's CommandList
        // heads, auto-run overlaid), taken before the interpreted-state swap
        // below. A jump or a standing-long-jump charge is not a run.
        let held = {
            let held = self.last_manual_drive.unwrap_or(state);
            let auto_run = self.auto_run
                || self
                    .command_interpreter
                    .as_ref()
                    .is_some_and(|interp| interp.auto_run);
            if auto_run {
                Self::overlay_auto_run(held)
            } else {
                held
            }
        };
        let slow_run_eligible =
            !world.player.is_airborne && !world.player.standing_long_jump_charge;

        // USE_CAST_MOVE — the retail autonomy dispatch
        // (`CMotionInterp::apply_current_movement`, acclient.c:344305):
        // while the latch is LOW the INTERPRETED (server-echo) state
        // drives, not raw WASD. The cast gesture occupies the single
        // forward slot (`RawMotionState::ApplyMotion` default arm
        // :332890 / interpreted mirror :332759) at zero locomotion, so
        // forward dies; the sidestep/turn slots are INDEPENDENT
        // (:344147 drives each separately) and whatever the server echo
        // carries keeps flowing — slidecast. Held keys stop driving
        // until a fresh input EDGE raises the latch
        // (ingest_drive_command) — fastcast's tap-to-break and the
        // "fight to move forward" metronome. Gait is preserved so
        // stance-speed bookkeeping is unchanged.
        let state = if self.interpreted_movement_active() {
            Self::interpreted_drive_state(
                self.movement_managers
                    .get(&world.player.guid)
                    .and_then(|manager| manager.motion_interp_ref())
                    .map(|minterp| &minterp.interpreted_state),
                state,
            )
        } else {
            state
        };

        let target_velocity = interpreted_velocity_for_state(heading, state, &capabilities);
        // SLOW-RUN detector: what the held keys produce at this slice's run
        // rate (re-derived only when the drive differs from them).
        let expected_mps = planar_speed(if held == state {
            target_velocity
        } else {
            interpreted_velocity_for_state(heading, held, &capabilities)
        });
        // G-7 / F1-6 — StandingLongJump root (turning stays allowed via
        // omega in the tail).
        let target_velocity = if world.player.standing_long_jump_charge {
            Vector3::zero()
        } else {
            target_velocity
        };
        let normal = world
            .player
            .last_contact_plane
            .map(|(p, _)| p.normal)
            .or_else(|| {
                if !pose.is_indoors() {
                    let g = pose.global_coords();
                    world.terrain_normal_at(g.x, g.y)
                } else {
                    None
                }
            })
            .unwrap_or(Vector3::new(0.0, 0.0, 1.0));

        let is_steep_unwalkable = normal.z < holtburger_world::spatial::FLOOR_Z;

        let smoothed_planar = if world.player.is_airborne {
            // Frozen world-frame launch velocity — mid-air WASD does not
            // re-aim the trajectory (retail contact gate).
            world.player.stop_coasting = None;
            world.player.current_planar_velocity
        } else if is_steep_unwalkable {
            // Feature 23: Steep Slope Sliding (N.z < FLOOR_Z)
            // Suppress WASD linear translation while preserving yaw turning.
            // Downward gravity projected along slope tangent drives downhill slide.
            world.player.stop_coasting = None;
            let mut v = Vector3::new(
                world.player.current_planar_velocity.x,
                world.player.current_planar_velocity.y,
                world.player.vertical_velocity,
            );
            let a_tangent = holtburger_world::spatial::slope_tangent_gravity(normal, -9.8000002);
            v.x += a_tangent.x * dt_s;
            v.y += a_tangent.y * dt_s;
            v.z += a_tangent.z * dt_s;

            let vel_mag_sq = v.length_squared();
            calc_friction(
                &mut v,
                normal,
                vel_mag_sq,
                PLAYER_GROUND_FRICTION_RETAIL,
                world.player.is_sledding,
                dt_s,
            );

            let mag_sq = v.length_squared();
            if mag_sq > MAX_VELOCITY * MAX_VELOCITY {
                let len = mag_sq.sqrt();
                v = (v / len) * MAX_VELOCITY;
            }

            world.player.current_planar_velocity.x = v.x;
            world.player.current_planar_velocity.y = v.y;
            world.player.current_planar_velocity.z = 0.0;
            world.player.vertical_velocity = v.z;
            Vector3::new(v.x, v.y, 0.0)
        } else {
            // Milestone 1 & 2 Grounded Acceleration, Sledding & Stop Coasting on walkable ground:
            let is_stopped = world.scene.local_server_controlled()
                || self.command_interpreter.as_ref().map_or(false, |i| i.controlled_by_server)
                || world.player.standing_long_jump_charge;
            let target_mag_sq = target_velocity.x * target_velocity.x + target_velocity.y * target_velocity.y;
            let mut v = if is_stopped {
                world.player.stop_coasting = None;
                world.player.is_sledding = false;
                Vector3::zero()
            } else if target_mag_sq > f32::EPSILON {
                // Re-pressing movement cancels coasting immediately (B13.2)
                world.player.stop_coasting = None;
                world.player.is_sledding = false;
                let mut v_active = target_velocity;
                v_active.z = 0.0;
                v_active
            } else if world.player.is_sledding {
                // SLEDDING GLIDE (Feature 24): passive high-speed glide when no WASD is pressed on slope > 10°
                world.player.stop_coasting = None;
                let mut v = Vector3::new(
                    world.player.current_planar_velocity.x,
                    world.player.current_planar_velocity.y,
                    world.player.vertical_velocity,
                );
                let a_tangent = holtburger_world::spatial::slope_tangent_gravity(normal, -9.8000002);
                v.x += a_tangent.x * dt_s;
                v.y += a_tangent.y * dt_s;
                v.z += a_tangent.z * dt_s;

                let vel_mag_sq = v.length_squared();
                calc_friction(
                    &mut v,
                    normal,
                    vel_mag_sq,
                    PLAYER_GROUND_FRICTION_RETAIL,
                    world.player.is_sledding,
                    dt_s,
                );

                let mag_sq = v.length_squared();
                if mag_sq > MAX_VELOCITY * MAX_VELOCITY {
                    let len = mag_sq.sqrt();
                    v = (v / len) * MAX_VELOCITY;
                }

                if mag_sq < holtburger_world::spatial::SLEDDING_LOW_VELOCITY_SQ {
                    v = Vector3::zero();
                    world.player.is_sledding = false;
                }

                world.player.current_planar_velocity.x = v.x;
                world.player.current_planar_velocity.y = v.y;
                world.player.current_planar_velocity.z = 0.0;
                world.player.vertical_velocity = v.z;

                Vector3::new(v.x, v.y, 0.0)
            } else {
                // Locomotion input ceased on walkable ground: execute retail link deceleration (Feature 26 / LOCALSIM-3)
                let current_mag_sq = world.player.current_planar_velocity.x * world.player.current_planar_velocity.x
                    + world.player.current_planar_velocity.y * world.player.current_planar_velocity.y;

                if world.player.stop_coasting.is_none()
                    && current_mag_sq >= PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC * PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC
                {
                    let current_speed = current_mag_sq.sqrt();
                    // 0.40s for Run->Ready (12 frames @ 30 fps), 0.20s for Walk->Ready (6 frames @ 30 fps)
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

            // Terminal velocity clamp: 50.0 m/s
            let mag_sq = v.x * v.x + v.y * v.y;
            if mag_sq > MAX_VELOCITY * MAX_VELOCITY {
                let len = mag_sq.sqrt();
                v.x = (v.x / len) * MAX_VELOCITY;
                v.y = (v.y / len) * MAX_VELOCITY;
            }

            // Low-speed cutoff snapping: snap to 0 when magnitude < 0.25 m/s
            let threshold_sq =
                PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC * PLAYER_VELOCITY_SNAP_THRESHOLD_M_PER_SEC;
            if v.x * v.x + v.y * v.y < threshold_sq {
                v.x = 0.0;
                v.y = 0.0;
                world.player.stop_coasting = None;
            }

            world.player.current_planar_velocity = v;
            v
        };
        let raw_delta = Vector3::new(
            smoothed_planar.x * dt_s,
            smoothed_planar.y * dt_s,
            if is_steep_unwalkable || world.player.is_sledding {
                world.player.vertical_velocity * dt_s
            } else {
                target_velocity.z * dt_s
            },
        );
        // A sticky idle slice shares the tail; drop any offset it noted.
        let _ = self.slow_run.take_leash_offset();
        self.finish_manual_slice_via_transition(
            world,
            pose,
            raw_delta,
            heading,
            state,
            &capabilities,
            dt_s,
        );
        self.observe_slow_run_slice(
            world,
            pose,
            &capabilities,
            dt_s,
            slow_run_eligible,
            expected_mps,
            planar_speed(raw_delta),
            held,
            state,
        );
        true
    }

    /// SLOW-RUN (2026-10-11) — feed one manual slice to the always-on
    /// slow-run detector ([`crate::slow_run_diag`]). `intended_planar_m` is the
    /// slice's own planar offset (before the PositionManager chain); the chain
    /// offset comes from the transition tail, the realized one from the pose.
    /// Diagnostics only: reads state, decides nothing.
    #[allow(clippy::too_many_arguments)]
    fn observe_slow_run_slice(
        &self,
        world: &WorldState,
        begin: holtburger_common::position::WorldPosition,
        capabilities: &holtburger_world::SelfMovementCapabilities,
        dt_s: f32,
        eligible_at_entry: bool,
        expected_mps: f32,
        intended_planar_m: f32,
        held: MotionState,
        drive: MotionState,
    ) {
        let leash_planar_m = self
            .slow_run
            .take_leash_offset()
            .unwrap_or(intended_planar_m);
        let realized_planar_m = world.local_player_runtime_pose().map_or(0.0, |after| {
            let a = begin.global_coords();
            let b = after.global_coords();
            planar_speed(Vector3::new(b.x - a.x, b.y - a.y, 0.0))
        });
        let grounded = eligible_at_entry && !world.player.is_airborne;
        let locomotion_held = held.forward.is_some() || held.sidestep.is_some();
        let rate_ratio = if grounded && locomotion_held && self.slow_run.rate_probe_due() {
            use holtburger_world::context::WorldContextExt;
            match world.player_composed_run_rate() {
                Some(composed) if composed > 1e-3 => capabilities.run_rate_scalar / composed,
                _ => 1.0,
            }
        } else {
            f32::NAN
        };
        let inv_dt = 1.0 / dt_s.max(1e-4);
        let slice = crate::slow_run_diag::SlowRunSlice {
            dt: dt_s,
            locomotion_held,
            grounded,
            expected_mps,
            intended_mps: intended_planar_m * inv_dt,
            leash_mps: leash_planar_m * inv_dt,
            realized_mps: realized_planar_m * inv_dt,
            rate_ratio,
        };
        let _ = self.slow_run.observe(slice, || {
            self.slow_run_context(world, capabilities, held, drive)
        });
    }

    /// SLOW-RUN — the drive-arm twin of [`Self::observe_slow_run_slice`]
    /// (`ClientSimulationSystem::advance_local_player_via_transition`). A
    /// local drive moves the body while keys may still be held: a server
    /// MoveTo/TurnTo that a held key no longer cancels (`?retailMoveToCancel`),
    /// the projection lane, an autonomous steer. It is measured against the
    /// held keys the same way. The drive axes read idle; `moveToActive` /
    /// `projectionActive` say which drive it was.
    pub(crate) fn observe_slow_run_drive_slice(
        &self,
        world: &WorldState,
        begin: holtburger_common::position::WorldPosition,
        dt_s: f32,
        intended_planar_m: f32,
    ) {
        let Ok(capabilities) = world.resolve_self_movement_capabilities() else {
            return;
        };
        let auto_run = self.auto_run
            || self
                .command_interpreter
                .as_ref()
                .is_some_and(|interp| interp.auto_run);
        let mut held = self.last_manual_drive.unwrap_or_default();
        if auto_run {
            held = Self::overlay_auto_run(held);
        }
        let expected_mps = planar_speed(interpreted_velocity_for_state(
            begin.rotation.to_heading(),
            held,
            &capabilities,
        ));
        let _ = self.slow_run.take_leash_offset();
        self.observe_slow_run_slice(
            world,
            begin,
            &capabilities,
            dt_s,
            !world.player.is_airborne,
            expected_mps,
            intended_planar_m,
            held,
            MotionState::default(),
        );
    }

    /// SLOW-RUN — every cause candidate, snapshotted once per incident.
    fn slow_run_context(
        &self,
        world: &WorldState,
        capabilities: &holtburger_world::SelfMovementCapabilities,
        held: MotionState,
        drive: MotionState,
    ) -> crate::slow_run_diag::SlowRunContext {
        use holtburger_world::context::WorldContextExt;
        let now = Instant::now();
        let age = |at: Option<Instant>| {
            at.map_or(f32::NAN, |t| now.saturating_duration_since(t).as_secs_f32())
        };
        let guid = world.player.guid;
        let (leash_armed, leash_budget_m, interpolating, sticky_active) = world
            .scene
            .body(SpatialBodyId::LocalPlayer(guid))
            .map_or((false, 0.0, false, false), |body| {
                let manager = &body.position_manager;
                (
                    manager.constraint.is_constrained(),
                    manager.constraint.constraint_pos_offset(),
                    manager.is_interpolating(),
                    manager.sticky.is_active(),
                )
            });
        let (held_forward, held_side, held_turn, held_run) = slow_run_axes(held);
        let (drive_forward, drive_side, drive_turn, drive_run) = slow_run_axes(drive);
        crate::slow_run_diag::SlowRunContext {
            server_controlled: world.scene.local_server_controlled(),
            latch_autonomous: self.last_move_was_autonomous,
            interpreted_drive: self.interpreted_movement_active(),
            pending_motions: self.local_registry_pending_motions(guid) as u32,
            moveto_active: self.moveto_is_active(guid),
            projection_active: self.server_controlled_projection.is_some(),
            interpolating,
            sticky_active,
            cast_lock_active: self.cast_hold_reclaim_enabled()
                && (self.local_cast_window_active || self.cast_request_in_flight()),
            forward_killed_by_cast_lock: self
                .command_interpreter
                .as_ref()
                .is_some_and(|interp| interp.forward_killed_by_cast_lock),
            leash_armed,
            leash_budget_m,
            indoor: world
                .local_player_runtime_pose()
                .is_some_and(|pose| pose.is_indoors()),
            echo_age_s: age(self.last_self_position_echo_at),
            ap_age_s: age(self.last_autonomous_position_sent_at),
            move_to_state_age_s: age(self.last_move_to_state_sent_at),
            server_motion_age_s: age(self.last_server_motion_at),
            server_motion_rate: self.last_server_motion_rate,
            position_event_ready: self.position_event_ready(world),
            heartbeats_sent: self.heartbeats_sent,
            capability_rate: capabilities.run_rate_scalar,
            server_run_rate: world.player.server_run_rate.unwrap_or(f32::NAN),
            composed_run_rate: world.player_composed_run_rate().unwrap_or(f32::NAN),
            held_forward,
            held_side,
            held_turn,
            held_run,
            drive_forward,
            drive_side,
            drive_turn,
            drive_run,
        }
    }

    /// A6-T1/T2 — the pipeline call + write-back tail shared by the
    /// manual-slice driver above: A7-R6 deferred-ethereal re-check
    /// (entity-side, deliberately OUTSIDE the pipeline per spec §1),
    /// the airborne gravity/terminal-clamp integration (outside — the
    /// pipeline consumes only the resulting Z delta), the
    /// `find_transitional_position` call, contact-transition
    /// bookkeeping (`land`/`begin_fall` + leave-ground stamp + the
    /// `InitLastKnownContactPlane` wall-normal carry), and the legacy
    /// tail (omega rotation prediction, force-position interpolation,
    /// runtime-pose write-back).
    #[allow(clippy::too_many_arguments)]
    fn finish_manual_slice_via_transition(
        &self,
        world: &mut WorldState,
        pose: holtburger_common::position::WorldPosition,
        raw_delta: Vector3,
        heading: f32,
        state: MotionState,
        capabilities: &holtburger_world::SelfMovementCapabilities,
        dt_s: f32,
    ) {
        // A7-R6 — resolve deferred ethereal expiries against the working
        // pose (flag off: no entity carries the pending bit ⇒ no-op).
        if holtburger_world::entity::USE_ETHEREAL_RECHECK {
            let player_global = pose.global_coords();
            let pending: Vec<_> = world
                .entities
                .iter()
                .filter(|e| e.ethereal_recheck_pending)
                .map(|e| {
                    let g = e.position.global_coords();
                    (e.guid, (g.x, g.y), world.entity_collision_radius(e))
                })
                .collect();
            for (guid, center, radius) in pending {
                let overlapping = holtburger_world::spatial::spheres_overlap_xy(
                    (player_global.x, player_global.y),
                    holtburger_world::spatial::PLAYER_CAPSULE_RADIUS,
                    center,
                    radius,
                );
                if let Some(entity) = world.entities.get_mut(guid) {
                    entity.resolve_ethereal_recheck(overlapping);
                }
            }
        }

        let was_airborne = world.player.is_airborne;
        // LANDING-BOUNCE (`?landingBounce`) — retail's lift-off quantum (Q1):
        // the elastic bounce the previous slice's landing left on this
        // grounded body (see `PlayerState::landing_bounce`). Consumed here
        // whether or not it lifts, so a stale bounce never outlives a slice.
        let lift_off = world.player.landing_bounce.take().filter(|b| {
            !was_airborne
                && self.landing_bounce_enabled()
                && b.normal_speed() >= LANDING_BOUNCE_LIFTOFF_MIN
        });
        let mut raw_delta = raw_delta;
        let mut descending = true;
        // Non-rising at TRUE slice entry (before the gravity add below). Gates
        // the settle-land EPS band only, so a slow riser (entry vz in
        // (0, |g|·dt]) is never force-landed mid-ascent by the 8 cm widening —
        // unlike `descending`, which is measured post-gravity.
        let mut entry_descending = true;
        let dz = if was_airborne {
            // Retail `UpdatePhysicsInternal` per-quantum order
            // (acclient.c:317701-317786): entry mag² (:317726) →
            // terminal clamp (:317740-317748) → friction slot (:317749;
            // never airborne — gated on ON_WALKABLE_TS, :316108) → stop
            // check (:317750-317756) → position from the CLAMPED/STOPPED
            // old velocity + half-step (:317757-317775) → v += a·q
            // (:317778-317783, unconditional). Stays outside the
            // transition pipeline; the pipeline consumes the deltas.
            let mut vx = world.player.current_planar_velocity.x;
            let mut vy = world.player.current_planar_velocity.y;
            let mut vz = world.player.vertical_velocity;
            // Capture the entry sign BEFORE any clamp/stop/gravity mutation —
            // "was the mover rising when the slice began?" (settle-land guard).
            entry_descending = vz <= 0.0;

            let contact_normal = world
                .player
                .last_contact_plane
                .map(|(p, _)| p.normal)
                .or_else(|| {
                    if !pose.is_indoors() {
                        let g = pose.global_coords();
                        world.terrain_normal_at(g.x, g.y)
                    } else {
                        None
                    }
                });

            // Feature 23: Steep Slope Sliding Downhill Tangential Gravity Acceleration
            // On a non-walkable slope (N.z < FLOOR_Z), retail calc_acceleration applies gravity
            // projected along the slope tangent: a_tangent = g - (g · n) n
            let is_steep_slope = match contact_normal {
                Some(n) => n.z < holtburger_world::spatial::FLOOR_Z && n.z > 0.0,
                None => false,
            };

            let (ax, ay, az) = if is_steep_slope {
                let n = contact_normal.unwrap();
                let a_tan = holtburger_world::spatial::slope_tangent_gravity(n, -9.8000002);
                (a_tan.x, a_tan.y, a_tan.z)
            } else {
                (0.0, 0.0, -9.8000002_f32)
            };

            let mut mag2 = vx * vx + vy * vy + vz * vz;
            let d;
            if mag2 > 0.0 {
                if mag2 > MAX_VELOCITY * MAX_VELOCITY {
                    // Two rounding steps — `normalize(v)` then `v *= 50`
                    // (:317742-317747), not a fused `v *= 50/|v|`.
                    let len = mag2.sqrt();
                    vx /= len;
                    vy /= len;
                    vz /= len;
                    vx *= MAX_VELOCITY;
                    vy *= MAX_VELOCITY;
                    vz *= MAX_VELOCITY;
                    mag2 = MAX_VELOCITY * MAX_VELOCITY;
                }
                // Stop check on the ENTRY mag² (post-clamp; retail never
                // recomputes it): zero the FULL 3D velocity when
                // mag² − 0.25² < 0.0002 (:317750-317756 — 0.0002_f32
                // shares bits with retail's 0.00019999999). Fires at a
                // vertical-jump apex; a running jump's planar component
                // keeps mag² above it. Do not stop if on a steep slope.
                if mag2 - 0.25 * 0.25 < 0.0002 && !is_steep_slope {
                    vx = 0.0;
                    vy = 0.0;
                    vz = 0.0;
                }
                // Position from the clamped/stopped OLD velocity plus the
                // half-step (:317757-317775); the planar delta replaces
                // the caller's pre-clamp `smoothed_planar * dt`.
                d = vz * dt_s + 0.5 * az * dt_s * dt_s;
                raw_delta.x = vx * dt_s + 0.5 * ax * dt_s * dt_s;
                raw_delta.y = vy * dt_s + 0.5 * ay * dt_s * dt_s;
            } else if is_steep_slope {
                d = 0.5 * az * dt_s * dt_s;
                raw_delta.x = 0.5 * ax * dt_s * dt_s;
                raw_delta.y = 0.5 * ay * dt_s * dt_s;
            } else {
                // mag² ≤ 0 skips the position add entirely — no lone
                // half-step term on the first from-rest fall quantum
                // (:317726-317735); gravity still rebuilds v below.
                d = 0.0;
                raw_delta.x = 0.0;
                raw_delta.y = 0.0;
            }
            // v += a·q outside the mag² branch (:317778-317783). The
            // stored speed may exceed MAX_VELOCITY by |a|·q until the
            // NEXT quantum's entry clamp re-caps it — retail stores the
            // same overshoot.
            vx += ax * dt_s;
            vy += ay * dt_s;
            vz += az * dt_s;
            world.player.current_planar_velocity.x = vx;
            world.player.current_planar_velocity.y = vy;
            world.player.vertical_velocity = vz;
            descending = vz <= 0.0;
            d
        } else if let Some(bounce) = lift_off {
            // LANDING-BOUNCE Q1 — `UpdatePhysicsInternal` (acclient.c:317701)
            // on the first walkable quantum: `calc_friction` returns early
            // (normal part >= 0.25, :316140) and the body moves by its physics
            // velocity on top of the animation offset. Only the bounce's
            // NORMAL part is added: the tangential residual stays with the
            // landing tail's friction model (the grounded direct-set owns
            // planar locomotion). The mover is rising, so neither descending
            // flag holds (no settle-land snap).
            let bn = bounce.normal * bounce.normal_speed();
            // BOUNCE-ALONG-SLOPE (`?bounceAlongSlope`): the quantum's own
            // locomotion step is laid on the plane it bounced off, as a
            // grounded step is — so on a descent the body clears the hill by
            // the bounce alone, not by the hill falling away under a level step.
            if self.bounce_along_slope_enabled() {
                let laid = velocity_along_plane(raw_delta, bounce.normal);
                raw_delta = laid;
            }
            raw_delta.x += bn.x * dt_s;
            raw_delta.y += bn.y * dt_s;
            descending = false;
            entry_descending = false;
            raw_delta.z + bn.z * dt_s
        } else {
            raw_delta.z
        };

        // Physics-parity 2026-07-03 (dossier B row 42, F10): with
        // ?retailLeash armed the WHOLE intended per-slice offset
        // (manual planar + integrated dz) passes through the COMPOSED
        // retail PositionManager::adjust_offset chain — interp-replace
        // → sticky planar-replace + heading → constraint scale and
        // accumulate ONCE — BEFORE the transition validates the move
        // (:388287-388304 chained at :320029). One interp window
        // advance, one budget burn, one sticky timeout tick per slice;
        // the interp drain rides along (step-then-drain) and its
        // commands land in the chain tail below. Contact input is the
        // PRE-move bit (retail reads `transient_state & 1` before the
        // frame moves). `None` (leash off / no body): the pre-F10
        // constrain hook runs verbatim — passthrough, bit-identical —
        // and the split interp/sticky tail keeps owning the frame.
        let intended_offset = Vector3::new(raw_delta.x, raw_delta.y, dz);
        let interp_base = capabilities.resolved_manual_run_speed();
        // Retail interp cap: `fUseAdjustedSpeed_ = 1` (acclient.c:45657)
        // → `get_adjusted_max_speed() * 2.0` (:389227-389241) — a
        // server-driven interpreted RunForward overrides the run-rate
        // base with `forward_speed / current_speed_factor` (FU2/row 32).
        let interp_max_speed = self
            .movement_managers
            .get(&world.player.guid)
            .and_then(|manager| manager.motion_interp_ref())
            .map(|minterp| minterp.adjusted_max_speed(interp_base))
            .unwrap_or(interp_base)
            * 2.0;
        let chain = world.scene.adjust_local_offset_chain(
            SpatialBodyId::LocalPlayer(world.player.guid),
            pose,
            intended_offset,
            dt_s,
            interp_max_speed,
            interp_base,
            !was_airborne,
        );
        let leash_delta = match &chain {
            Some(out) => out.offset,
            None => world.constrain_local_manual_delta(intended_offset),
        };
        // SLOW-RUN detector: the slice's offset after interp / sticky / leash.
        self.slow_run.note_leash_offset(planar_speed(leash_delta));
        // physics-collision-2: `?setupPlayerBody=off` runtime carrier.
        let (object, mut gates) =
            Self::transition_profile_with_body(world, self.setup_player_body_enabled());
        // (2026-06-30) — apply the `?roofGrounding=off` runtime carrier over the
        // const default baked by `transition_profile` (mirrors faithful_stepup).
        gates.outdoor_static_grounding = self.outdoor_static_grounding_enabled();
        // (2026-07-02) — apply the `?retailGround=off` runtime carrier.
        gates.retail_ground = self.retail_ground_enabled();
        // TIER-3 (2026-07-28) — the three COL-16/COL-17/isOnGround carriers.
        gates.world_frame_terrain_plane = self.terrain_plane_frame_enabled();
        gates.airborne_check_contact = self.airborne_check_contact_enabled();
        gates.walkable_landing_ground = self.walkable_landing_ground_enabled();
        let end = holtburger_common::position::WorldPosition {
            landblock_id: pose.landblock_id,
            coords: Vector3::new(
                pose.coords.x + leash_delta.x,
                pose.coords.y + leash_delta.y,
                pose.coords.z + leash_delta.z,
            ),
            rotation: pose.rotation,
        };
        let input = holtburger_world::spatial::transition::TransitionInput {
            begin: pose,
            end,
            object,
            // LANDING-BOUNCE Q1: the bouncing body enters WITHOUT the grounded
            // latch — retail `get_object_info` → `check_contact` drops CONTACT
            // for `v·N > 2e-4` (acclient.c:316536), so `transitional_insert`'s
            // step-down (which needs CONTACT, ACE Transition.cs:843) never
            // re-plants it.
            airborne: was_airborne || lift_off.is_some(),
            descending,
            entry_descending,
            force_grounded: false,
            gates,
            last_known_wall_normal: world.player.last_known_wall_normal,
            // Retail stationary-fall carry — seed the transition from the
            // persistent counter (retail `CPhysicsObj::transition` seeds from
            // `transient_state` 0x10/0x20, acclient.c:320104-320115); the
            // read-back below persists the result. Without the carry the
            // resting-floor synthesis (validate_transition,
            // acclient.c:312283-312311) can never fire and a geometry-wedged
            // fall (grocer-seam riser: every slice COLLIDED, contact cleared,
            // pose restored) hovers frozen forever with input ignored.
            frames_stationary_fall: world.player.frames_stationary_fall,
            // USE_RETAIL_GROUND: seed the transition with the mover's stored
            // contact plane (retail `get_object_info` → `init_contact_plane`).
            last_contact_plane: world.player.last_contact_plane,
            // USE_AIRBORNE_CHECK_CONTACT: the mover's PHYSICS velocity at slice
            // entry, for retail's exact `check_contact` dot (acclient.c:316536).
            // Read AFTER the airborne gravity/clamp block above, so it is the
            // velocity the slice's offset was actually integrated from. On a
            // LANDING-BOUNCE Q1 slice it carries the bounce's normal part.
            physics_velocity: Vector3::new(
                world.player.current_planar_velocity.x,
                world.player.current_planar_velocity.y,
                world.player.vertical_velocity,
            ) + lift_off
                .map(|b| b.normal * b.normal_speed())
                .unwrap_or_else(Vector3::zero),
        };
        let outcome = holtburger_world::spatial::transition::find_transitional_position_dispatch(
            &*world,
            &input,
            self.faithful_transition_enabled(),
            self.faithful_outdoor_enabled(),
            self.faithful_stepup_enabled(),
        );
        let mut pose = outcome.pose;
        // FU-3 (2026-07-20) — dynamic-entity collision arm for the LIVE faithful
        // driver (USE_FAITHFUL_ENTITY_COLLISION, default-off). The faithful
        // branch of `find_transitional_position_dispatch` collides only cell
        // env-BSP + baked cell statics; dynamic entities (doors, monsters,
        // players) never block here. When on, clamp the REALIZED lateral
        // residual against collidable entity cylinders, mirroring where the
        // non-faithful chain applies `clamp_delta_against_entities` per-step
        // inside `insert_check_offset` (transition.rs). CRITICAL: XY-only — the
        // grounding/contact-plane/frames_stationary_fall state derived from
        // `outcome` below reads `outcome`, never `pose`, so a blocked entity
        // cannot corrupt grounding. `Entity::is_collidable` already exempts
        // ETHEREAL|IGNORE_COLLISIONS (an open door passes for free); the
        // IGNORE_CREATURES object-state gate is honored like GeometryCaches.
        //
        // `?objCollideInTransition` (obj_collision.rs): the faithful driver
        // collides these objects INSIDE the transition (retail
        // `CObjCell::find_obj_collisions`), so this post-transition clamp —
        // and the door-stopgap cell relabel it carries — stand down.
        if self.faithful_transition_enabled()
            && self.faithful_entity_collision_enabled()
            && !holtburger_world::spatial::obj_collision::obj_collide_in_transition_enabled()
            && object.state
                & holtburger_world::spatial::transition::object_info_state::IGNORE_CREATURES
                == 0
        {
            use holtburger_world::spatial::transition::TransitionEnv as _;
            // Same prefilter shape as `GeometryCaches::gather` (transition.rs):
            // realized/requested travel + radius + 2m slack.
            let prefilter = leash_delta.length() + object.radius + 2.0;
            let colliders = world.entity_colliders_near(
                &input.begin,
                prefilter,
                object.self_guid,
                gates.skip_parented_entities,
            );
            // COL-DIAG (2026-08-04, `?fu3Diag=on`) — ground truth for "creatures
            // still walk through while doors block". Doors and creatures share
            // this gather and this clamp; the ONLY divergence is the narrow
            // phase (`bsp=` below counts colliders that took the precise arm,
            // the rest took the swept circle). Logged BEFORE the emptiness
            // check so "gather returned nothing" is distinguishable from
            // "gathered but did not clamp" — the exact ambiguity that made this
            // unresolvable by reading code. ~1 line/second at a 30 Hz slice.
            if self.fu3_diag_runtime {
                let n = self.fu3_diag_tick.get().wrapping_add(1);
                self.fu3_diag_tick.set(n);
                if n % 30 == 0 {
                    let begin_g = input.begin.global_coords();
                    let (mut near_d, mut near_r, mut n_bsp) = (f32::MAX, 0.0f32, 0usize);
                    for c in &colliders {
                        if c.bsp.is_some() {
                            n_bsp += 1;
                        }
                        let dx = c.center_xy.0 - begin_g.x;
                        let dy = c.center_xy.1 - begin_g.y;
                        let d = (dx * dx + dy * dy).sqrt();
                        if d < near_d {
                            near_d = d;
                            near_r = c.radius;
                        }
                    }
                    log::info!(
                        "[fu3] colliders={} bsp={} nearest_d={:.2} nearest_r={:.2} \
                         player_r={:.2} prefilter={:.2} interp_drives={} \
                         interp_fwd={}",
                        colliders.len(),
                        n_bsp,
                        if colliders.is_empty() { -1.0 } else { near_d },
                        near_r,
                        object.radius,
                        prefilter,
                        // Item-3 carrier: is the SERVER-ECHO state driving, and
                        // does it still claim forward? A stale `1/1` pair with no
                        // key held is the "click makes me walk forward" latch.
                        self.interpreted_movement_active() as u8,
                        self.movement_managers
                            .get(&world.player.guid)
                            .and_then(|m| m.motion_interp_ref())
                            .map(|mi| mi.interpreted_state.forward_command.is_some() as u8)
                            .unwrap_or(0),
                    );
                }
            }
            if !colliders.is_empty() {
                let begin_g = input.begin.global_coords();
                let realized_g = pose.global_coords();
                // Lateral residual the transition actually realized (global XY;
                // z carried at 0 — entity collision is lateral only).
                let lateral = Vector3::new(
                    realized_g.x - begin_g.x,
                    realized_g.y - begin_g.y,
                    0.0,
                );
                let clamped = holtburger_world::spatial::clamp_delta_against_entities(
                    &colliders,
                    &input.begin,
                    lateral,
                    object.radius,
                );
                // Apply only the CORRECTION. Landblocks are axis-aligned, so a
                // global-XY delta equals a local-XY delta — safe to add to the
                // realized pose's local coords without a rebucket. Z untouched.
                pose.coords.x += clamped.x - lateral.x;
                pose.coords.y += clamped.y - lateral.y;
                // OpenAC comparison 2026-10-04 (doors F1, stopgap): retail
                // collides doors INSIDE the transition, so the cell always
                // matches the final pose. This correction runs after it: a
                // mover the transition carried across a doorway threshold and
                // the door leaf then pulled back would keep the wrong cell id
                // (indoor/outdoor flicker, wrong-cell walls). Re-derive the
                // cell for the corrected pose. The full fix moves entity
                // collision into the driver (report F1).
                let corrected = (clamped.x - lateral.x).abs() > 1e-6
                    || (clamped.y - lateral.y).abs() > 1e-6;
                // Collision round 2 (critic issue 4): re-derive it the way
                // the driver would — retail `find_cell_list` from the pose's
                // cell, `point_in_cell` at the SPHERE CENTRE, kept when no
                // cell claims it — instead of the legacy exit test and
                // `current_cell` at the FEET, which undid F3 at doorways.
                if corrected {
                    pose = holtburger_world::spatial::faithful_bridge::faithful_cell_for_pose(
                        &world.scene,
                        &pose,
                        &object,
                    );
                }
            }
        }
        // DAT-01 phase 2d (2026-07-27) — BAKED PROCEDURAL SCENERY collision
        // (COL-01 "walk through trees" sev 1, COL-29 "rocks don't block"
        // sev 2). DEFAULT-OFF via `USE_SCENERY_COLLISION`; see that const's
        // doc for why this one deliberately ships gated.
        //
        // SITED HERE, not in the legacy statics/building clamp chain in
        // `advance_local_pose_for_manual_drive_slice`. That chain looks like
        // the natural home — it is literally the outdoor-static AABB sweep
        // plus the static-BSP push-out — but it is UNREACHABLE: the slice
        // returns at `:4221` under `USE_UNIFIED_TRANSITION` (`:644`, true),
        // so everything from `:4226` to the legacy entity pass is dead code.
        // An arm added there would pass its flag-off smoke while doing
        // nothing, and would keep passing after the flag was flipped on.
        // The LIVE path is `find_transitional_position_dispatch` above, and
        // this post-transition XY correction is the same shape the FU-3
        // entity arm immediately above uses — the established way to add a
        // collision family the faithful driver does not itself carry.
        //
        // Retail collides scenery INSIDE the transition, as a static
        // `CPhysicsObj` in the landcell's shadow list
        // (`CLandBlock::get_land_scenes` -> `add_obj_to_cell`,
        // acclient.c:352708-352717) reached through
        // `CObjCell::find_obj_collisions` -> rung 2
        // `CCylSphere::intersects_sphere(cyl, &m_position, m_scale, …)`
        // (acclient.c:316232-316272). Registering scenery as real
        // `CObjCell` occupants of the ported driver is the faithful
        // end-state and is deliberately NOT phase 2 — it needs a
        // cylsphere-bearing occupant type the driver's narrow phase does not
        // have yet. What ships here is the same geometry and the same time
        // of impact, applied as a residual correction.
        //
        // CRITICAL, and inherited verbatim from FU-3: XY-ONLY. The
        // grounding / contact-plane / frames_stationary_fall state below
        // reads `outcome`, never `pose`, so a blocked tree cannot corrupt
        // grounding.
        //
        // The reachability bump is OUTSIDE the gate on purpose: a counter
        // that only moved when the flag was ON could never have distinguished
        // "arm off" from "arm in dead code", which is precisely the mistake
        // this siting corrects. Site reached + `const` true ⇒ body runs.
        world.scene.note_scenery_arm_reached();
        if USE_SCENERY_COLLISION {
            let radius = input.object.radius;
            let begin_g = input.begin.global_coords();
            let realized_g = pose.global_coords();
            // The lateral residual the transition actually realized.
            let lateral = Vector3::new(
                realized_g.x - begin_g.x,
                realized_g.y - begin_g.y,
                0.0,
            );
            let clamped =
                world
                    .scene
                    .clamp_delta_against_scenery(&input.begin, lateral, radius);
            pose.coords.x += clamped.x - lateral.x;
            pose.coords.y += clamped.y - lateral.y;
            // Depenetration at the corrected pose — a slice that STARTS
            // inside a trunk (teleport, server force-position, a scenery
            // batch draining under the player) has no swept solution, so the
            // stop-and-slide above cannot recover it. Lateral only, same
            // contract as the clamp.
            let corrected = pose.global_coords();
            let h = holtburger_world::spatial::PLAYER_CAPSULE_HEIGHT;
            // ACE two-sphere cylinder: low at feet+radius, high at head−radius.
            let low = Vector3::new(corrected.x, corrected.y, corrected.z + radius);
            let high = Vector3::new(
                corrected.x,
                corrected.y,
                corrected.z + (h - radius).max(radius),
            );
            if let Some(disp) =
                world
                    .scene
                    .resolve_scenery_pushout(&input.begin, &[low, high], radius, 2)
            {
                pose.coords.x += disp.x;
                pose.coords.y += disp.y;
            }
        }
        // CLAMP-REPLANT (`?clampReplant`, see `USE_CLAMP_REPLANT`): retail
        // collides scenery inside the transition, so a body stopped by a trunk
        // is validated where it stops. When the XY corrections above moved a
        // grounded body, re-run the transition over the clamped offset and
        // take its pose, contact plane and grounding; the plane carry below
        // then has nothing left to correct.
        let post_clamp_m = {
            let realized = outcome.pose.global_coords();
            let corrected = pose.global_coords();
            (corrected.x - realized.x).hypot(corrected.y - realized.y)
        };
        let outcome = if self.clamp_replant_enabled()
            && !was_airborne
            && outcome.grounded
            && post_clamp_m > CLAMP_REPLANT_MIN_M
        {
            match self.replant_after_clamp(&*world, &input, &outcome, &pose, leash_delta) {
                Some(replanted) => {
                    pose = replanted.pose;
                    replanted
                }
                None => outcome,
            }
        } else {
            outcome
        };
        // CLAMP-ALONG-GROUND (`?clampAlongGround`): the two XY-only
        // corrections above (FU-3 entities, scenery) moved a grounded body
        // off the plane the transition settled it on. Carry z along that
        // plane for the total correction, so a runner held back by a trunk
        // on a slope keeps its feet on the ground instead of floating or
        // sinking by step × tanθ. Grounding state below still reads
        // `outcome`, as before.
        if self.clamp_along_ground_enabled()
            && outcome.grounded
            && let Some((plane, _)) = outcome.contact_plane.as_ref()
        {
            let realized = outcome.pose.global_coords();
            let corrected = pose.global_coords();
            let (cx, cy) = (corrected.x - realized.x, corrected.y - realized.y);
            let n = plane.normal;
            if (cx != 0.0 || cy != 0.0) && n.z > 0.1 {
                pose.coords.z -= (n.x * cx + n.y * cy) / n.z;
            }
        }
        // Bug 17 (2026-10-07): retail and OpenAC update the mover's contact
        // state ONLY from a transition that succeeded AND moved it.
        // `CPhysicsObj::UpdateObjectInternal` skips the transition for an
        // unchanged position and, when the transition fails, keeps both the
        // position and Contact/OnWalkable (acclient.c:322781-322840); OpenAC
        // gates the same update on `resolveResult.Ok && candidateMoved`
        // (PlayerMovementController.cs:1982). Ours re-derived "grounded" from
        // every slice, so a failed or zero-length slice at a lip or on a steep
        // stretch left the ground (begin_fall) and the player "hopped".
        let candidate_moved = leash_delta.length_squared() > 0.0;
        let transition_ok = !matches!(
            outcome.state,
            holtburger_world::spatial::collision::TransitionState::Collided
                | holtburger_world::spatial::collision::TransitionState::Invalid
        );
        let keep_ground = !was_airborne && !outcome.grounded && !(transition_ok && candidate_moved);
        if keep_ground {
            let n = self.ground_keep_logs.get();
            if n < 40 {
                self.ground_keep_logs.set(n + 1);
                // warn: the wasm console logger routes WARN and above only.
                log::warn!(
                    "[ground-keep] state={:?} moved={} cell=0x{:08X} — contact kept (retail: failed/zero-length transition keeps OnWalkable)",
                    outcome.state,
                    candidate_moved,
                    pose.landblock_id.0,
                );
            }
        }
        // InitLastKnownContactPlane equivalent — a step with no wall
        // leaves the prior tracked plane intact.
        if let Some(n) = outcome.wall_normal {
            world.player.last_known_wall_normal = Some(n);
        }
        // USE_RETAIL_GROUND — the retail `SetPositionInternal` contact-plane
        // copy-out (acclient.c:322538-322590): the stored plane mirrors the
        // transition's result EXACTLY, including clearing when no plane was
        // touched (retail sets `contact_plane_valid` from the transition every
        // frame — a jump arc therefore drops the plane on its first airborne
        // frame and nothing re-seeds mid-air).
        if gates.retail_ground && !keep_ground {
            world.player.last_contact_plane = outcome.contact_plane;
        }
        // Retail stationary-fall read-back (`CPhysicsObj::report_collision_end`,
        // acclient.c:321862-321918): once the counter exceeds 1 retail zeroes
        // `m_velocityVector` (the wedged fall stops accumulating speed); the
        // persistent store keeps 1/2 (`transient_state` 0x10/0x20) and clears
        // on 0 and on 3 (3 ⇔ the resting-floor synthesis grounded the mover
        // this frame — `outcome.grounded`/`contact_plane` already carry the
        // synthesized plane through the normal landing tail below).
        //
        // Kill only on the frame the counter ADVANCED: retail kills on every
        // `>1` frame, but retail integrates gravity into the SAME frame's move
        // (`UpdatePhysicsInternal` velocity-then-position, acclient.c:317701-
        // 317786), so a killed fall always moves — and validates — on its next
        // frame. Our airborne lane integrates position from the PREVIOUS
        // slice's velocity, so the slice after a kill is a zero-offset one:
        // `calc_num_steps == 0` skips `validate_transition` (driver_validate.rs
        // :373-387) and the outcome ECHOES the stored counter. Re-killing on
        // that echo would zero the just-integrated gravity velocity forever —
        // the exact frozen-airborne loop this carry exists to break.
        let fsf_advanced =
            outcome.frames_stationary_fall != world.player.frames_stationary_fall;
        if outcome.frames_stationary_fall > 1 && fsf_advanced {
            world.player.current_planar_velocity = Vector3::zero();
            world.player.vertical_velocity = 0.0;
        }
        world.player.frames_stationary_fall = match outcome.frames_stationary_fall {
            1 | 2 => outcome.frames_stationary_fall,
            _ => 0,
        };
        if was_airborne && outcome.grounded {
            // Retail grounded-frame friction on the RESIDUAL physics
            // velocity: `calc_friction` is gated on ON_WALKABLE_TS
            // (acclient.c:316108, acclient.h:3691), first true on the
            // quantum AFTER the transition plants the mover — which is
            // exactly this landing tail (our slice end == retail's next
            // quantum start). sledding=false (players never carry
            // SLEDDING_PS); post-friction, the retail stop slot zeroes
            // the residual when entry mag² − 0.25² < 0.0002
            // (:317750-317756). Acts ONLY on the stored physics velocity
            // (the landing carry / knockback residual) — grounded
            // locomotion direct-sets the planar store from interpreted
            // state on the NEXT slice, so normal walking is untouched.
            // A persistent multi-slice residual channel (retail
            // set_velocity, F8) is not modeled yet; today the residual
            // lives from touchdown until the next grounded direct-set.
            //
            // LANDING-BOUNCE (2026-10-11, `?landingBounce`): BEFORE that
            // friction, the landing quantum's own collision response —
            // `CPhysicsObj::handle_all_collisions` (acclient.c:321808)
            // reflects the velocity off the contact normal,
            // `v -= (1 + elasticity)(v·n)n` for `v·n < 0` (:321872-321886),
            // `apply_bounce` because the body was not on walkable before
            // (:321830-321833), only while `frames_stationary_fall <= 1`
            // (:321862). OpenAC: PhysicsObjUpdate.HandleAllCollisions. The
            // friction below then sees the bounced velocity, exactly as
            // retail's next quantum does: a normal part under 0.25 m/s is
            // projected out (the old "stick"), one at or above it makes
            // `calc_friction` return early (:316140) and the body lifts off
            // on the next slice (`PlayerState::landing_bounce`).
            let mut bounce = None;
            if gates.retail_ground {
                let mut v = Vector3::new(
                    world.player.current_planar_velocity.x,
                    world.player.current_planar_velocity.y,
                    world.player.vertical_velocity,
                );
                // Grounded via terrain snap may carry no explicit plane;
                // flat normal makes the projection a no-op (pure decay).
                // BOUNCE-ALONG-SLOPE: the settle band grounds a hovering body
                // without a plane; retail's collision normal for that landing
                // is the terrain plane it touches (acclient.c:314242), so take
                // the terrain normal under the feet, not a level one.
                let along_slope =
                    self.landing_bounce_enabled() && self.bounce_along_slope_enabled();
                let normal = outcome
                    .contact_plane
                    .map(|(plane, _)| plane.normal)
                    .or_else(|| {
                        if along_slope && !pose.is_indoors() {
                            let g = pose.global_coords();
                            world.terrain_normal_at(g.x, g.y)
                        } else {
                            None
                        }
                    })
                    .unwrap_or(Vector3::new(0.0, 0.0, 1.0));
                // BOUNCE-ALONG-SLOPE: this landing ends a bounce lift-off — the
                // bounce is spent and never relaunches again (no hop chain).
                let spent = along_slope && world.player.bounce_relaunched;
                let bounce_on =
                    self.landing_bounce_enabled() && outcome.frames_stationary_fall <= 1;
                if bounce_on {
                    v = retail_landing_bounce(v, normal, local_player_elasticity(world));
                }
                let mag2 = v.dot(&v);
                let friction = if USE_RETAIL_GROUND_FRICTION {
                    PLAYER_GROUND_FRICTION_RETAIL
                } else {
                    PLAYER_GROUND_FRICTION_PER_SEC
                };
                calc_friction(&mut v, normal, mag2, friction, world.player.is_sledding, dt_s);
                if mag2 - 0.25 * 0.25 < 0.0002 {
                    v = Vector3::zero();
                }
                if bounce_on {
                    let b = holtburger_world::player::LandingBounce {
                        velocity: v,
                        normal,
                    };
                    if b.normal_speed() >= LANDING_BOUNCE_LIFTOFF_MIN && !spent {
                        bounce = Some(b);
                    }
                }
                world.player.current_planar_velocity.x = v.x;
                world.player.current_planar_velocity.y = v.y;
                world.player.vertical_velocity = v.z;
            }
            world.player.land();
            // HitGround has run (land() = retail set_on_walkable(1) →
            // `MovementManager::HitGround`, :318502 → :344429); the bounce
            // waits for the lift-off quantum.
            world.player.landing_bounce = bounce;
        }
        // Bug 17 (2026-10-07): an airborne mover pressed against a too-steep
        // face (a thatch roof, a cliff) loses the into-face part of its
        // velocity, as retail's collision response does
        // (`CPhysicsObj::handle_all_collisions`, acclient.c:321881:
        // `v -= (1 + e)(v·n) n` for `v·n < 0`, elasticity 0.05 — OpenAC
        // PhysicsObjUpdate.HandleAllCollisions). Without it the launch velocity
        // stayed frozen while sliding down the face and threw the player off
        // at the next edge ("flies off").
        if was_airborne
            && !outcome.grounded
            && let Some((plane, _)) = outcome.contact_plane
        {
            let n_new = plane.normal;
            if let Some(n_last) = world.player.last_known_wall_normal {
                if (n_new - n_last).length_squared() > holtburger_world::spatial::RETAIL_EPSILON {
                    let v = Vector3::new(
                        world.player.current_planar_velocity.x,
                        world.player.current_planar_velocity.y,
                        world.player.vertical_velocity,
                    );
                    match holtburger_world::spatial::crease_slide_projection(v, n_last, n_new) {
                        holtburger_world::spatial::CreaseSlideResult::Slid(v_crease) => {
                            world.player.current_planar_velocity.x = v_crease.x;
                            world.player.current_planar_velocity.y = v_crease.y;
                            world.player.vertical_velocity = v_crease.z;
                        }
                        holtburger_world::spatial::CreaseSlideResult::Blocked => {
                            world.player.current_planar_velocity = Vector3::zero();
                            world.player.vertical_velocity = 0.0;
                        }
                        holtburger_world::spatial::CreaseSlideResult::DegenerateSinglePlane(v_tangent) => {
                            world.player.current_planar_velocity.x = v_tangent.x;
                            world.player.current_planar_velocity.y = v_tangent.y;
                            world.player.vertical_velocity = v_tangent.z;
                        }
                    }
                }
            } else {
                let mut v = Vector3::new(
                    world.player.current_planar_velocity.x,
                    world.player.current_planar_velocity.y,
                    world.player.vertical_velocity,
                );
                let d = v.dot(&n_new);
                if d < 0.0 {
                    const ELASTICITY: f32 = 0.05;
                    v = v - n_new * ((1.0 + ELASTICITY) * d);
                    world.player.current_planar_velocity.x = v.x;
                    world.player.current_planar_velocity.y = v.y;
                    world.player.vertical_velocity = v.z;
                }
            }
            world.player.last_known_wall_normal = Some(n_new);
        }
        if !was_airborne && !outcome.grounded && !keep_ground {
            let n = self.ground_loss_logs.get();
            if n < 40 {
                self.ground_loss_logs.set(n + 1);
                // warn: the wasm console logger routes WARN and above only.
                log::warn!(
                "[ground-loss] state={:?} cp={} z {:.2}->{:.2} d=({:.2},{:.2},{:.2}) lastcp_nz={:?} cell=0x{:08X}",
                outcome.state,
                outcome.contact_plane.is_some(),
                input.begin.coords.z,
                pose.coords.z,
                leash_delta.x,
                leash_delta.y,
                leash_delta.z,
                input.last_contact_plane.map(|(p, _)| p.normal.z),
                pose.landblock_id.0,
                );
            }
            world.player.begin_fall();
            // A3-D3-5: retail leave-ground launch velocity. LIVE —
            // `USE_LEAVE_GROUND_VELOCITY` ships `true`, so this is NOT a no-op
            // (`CMotionInterp::get_leave_ground_velocity`, acclient.c:343806).
            stamp_leave_ground_velocity(world, heading, state, capabilities);
            // LANDING-BOUNCE Q1 tail — `get_leave_ground_velocity` takes the
            // motion state's velocity with z = the pending jump v_z (0: the
            // jump extent was consumed at launch) — a moving lander's bounce
            // ends here, a hand's width up — but a body with NO state
            // velocity keeps its physics velocity, bounce included
            // (:343822-343840): the standing hop.
            if let Some(b) = lift_off {
                let moving =
                    leave_ground_velocity_for_state(heading, state, capabilities, Vector3::zero())
                        .length_squared()
                        > 0.0;
                if !moving {
                    world.player.vertical_velocity = b.velocity.z;
                } else if self.bounce_along_slope_enabled() {
                    // BOUNCE-ALONG-SLOPE (`?bounceAlongSlope`): the stamped
                    // horizontal launch, laid on the plane the body bounced off
                    // (as a grounded step would be) plus the bounce's normal
                    // speed — on a descent the body follows the hill a few mm
                    // clear of it instead of flying off it.
                    let planar = world.player.current_planar_velocity;
                    let v = velocity_along_plane(Vector3::new(planar.x, planar.y, 0.0), b.normal)
                        + b.normal * b.normal_speed();
                    world.player.current_planar_velocity.x = v.x;
                    world.player.current_planar_velocity.y = v.y;
                    world.player.vertical_velocity = v.z;
                }
                // The landing that ends this hop is the end of the bounce.
                world.player.bounce_relaunched = self.bounce_along_slope_enabled();
            }
        }
        // USE_SLIDE_FRAME_FRICTION (DEFAULT OFF — deviation escape hatch):
        // friction on a contact-but-NOT-grounded slide frame. Retail
        // applies NO friction here — `calc_friction` is gated on
        // ON_WALKABLE_TS (acclient.c:316108), never set by a too-steep
        // plane — so a retail cliff slide keeps full gravity acceleration
        // while the transition pins the pose to the face. The retail
        // grounded-residual placement is the landing tail above.
        if USE_SLIDE_FRAME_FRICTION
            && gates.retail_ground
            && !outcome.grounded
            && let Some((plane, _)) = outcome.contact_plane
        {
            let mut v = Vector3::new(
                world.player.current_planar_velocity.x,
                world.player.current_planar_velocity.y,
                world.player.vertical_velocity,
            );
            let mag2 = v.dot(&v);
            calc_friction(
                &mut v,
                plane.normal,
                mag2,
                PLAYER_GROUND_FRICTION_RETAIL,
                world.player.is_sledding,
                dt_s,
            );
            world.player.current_planar_velocity.x = v.x;
            world.player.current_planar_velocity.y = v.y;
            world.player.vertical_velocity = v.z;
        }

        // Feature 24: Sledding State & High-Speed Glide
        let contact_normal = outcome
            .contact_plane
            .map(|(plane, _)| plane.normal)
            .or_else(|| {
                if !pose.is_indoors() {
                    let g = pose.global_coords();
                    world.terrain_normal_at(g.x, g.y)
                } else {
                    None
                }
            })
            .unwrap_or(Vector3::new(0.0, 0.0, 1.0));

        let speed_sq = world.player.current_planar_velocity.length_squared()
            + world.player.vertical_velocity * world.player.vertical_velocity;

        let is_active_locomotion = state.forward.is_some() || state.sidestep.is_some();

        // Entry: slope > 10° (N.z < 0.98480775) and speed >= 2.5 m/s (speed_sq >= 6.25) when not actively driving
        if !is_active_locomotion
            && contact_normal.z < holtburger_world::spatial::SLEDDING_STEEP_NORMAL_Z
            && speed_sq >= holtburger_world::spatial::SLEDDING_HIGH_VELOCITY_SQ
            && outcome.grounded
        {
            world.player.is_sledding = true;
        }

        // Exit: speed drops below 1.25 m/s (speed_sq < 1.5625) or active locomotion engaged
        if world.player.is_sledding
            && (speed_sq < holtburger_world::spatial::SLEDDING_LOW_VELOCITY_SQ
                || is_active_locomotion)
        {
            world.player.is_sledding = false;
        }

        // Sledding Heading Alignment (acclient.c:322806):
        if world.player.is_sledding && world.player.current_planar_velocity.length_squared() > 1e-4 {
            let slide_heading = Vector3::zero().heading_to(&world.player.current_planar_velocity);
            pose.rotation = Quaternion::from_heading(slide_heading);
        }

        // Fell-through-world failsafe (2026-07-01, re-homed 2026-07-02).
        // Originally landed in the LEGACY slice body (commit 0287828f), which
        // `USE_UNIFIED_TRANSITION` made unreachable — `airborne_secs` never
        // accumulated and the failsafe never ran (the "@teletome is the only
        // rescue" symptom). This is the LIVE-path home: accumulate airborne
        // time each slice; after a freefall longer than any legitimate drop
        // (6 s) AND a depth well below the outdoor terrain at the mover's
        // global XY, re-seat the pose on the terrain floor (clear a stale
        // indoor cell to the outdoor bucket, rebucket, snap z, land()).
        const FELL_THROUGH_MIN_AIRBORNE_SECS: f32 = 6.0;
        const FELL_THROUGH_TERRAIN_MARGIN: f32 = 50.0;
        if world.player.is_airborne {
            world.player.airborne_secs += dt_s;
            if world.player.airborne_secs >= FELL_THROUGH_MIN_AIRBORNE_SECS {
                let global = pose.global_coords();
                if let Some(tz) = world.terrain_height_at(global.x, global.y)
                    && pose.coords.z < tz - FELL_THROUGH_TERRAIN_MARGIN
                {
                    log::warn!(
                        "[fell-through-failsafe] airborne {:.1}s at z={:.1} (terrain {:.1}) cell 0x{:08X} — re-seating on terrain",
                        world.player.airborne_secs,
                        pose.coords.z,
                        tz,
                        pose.landblock_id.0,
                    );
                    pose.landblock_id = Guid((pose.landblock_id.0 & 0xFFFF_0000) | 0x0001);
                    pose.coords.z = tz + 0.005;
                    pose = pose.rebucket_outdoor_landblock().normalize_outdoor_cell();
                    world.player.land();
                }
            }
        } else {
            world.player.airborne_secs = 0.0;
        }

        // Legacy tail: local rotation prediction + force-position
        // interpolation + runtime write-back (same shape as the legacy
        // slice's tail; the pipeline already rebucketted per step).
        let omega = local_omega_for_state(state, capabilities);
        let is_server_locked = world.scene.local_server_controlled()
            || self.command_interpreter.as_ref().map_or(false, |i| i.controlled_by_server);
        let smoothed_omega = if is_server_locked {
            world.player.current_turn_omega = 0.0;
            0.0
        } else {
            let target_omega = omega;
            let smoothed = step_rotational_velocity(
                world.player.current_turn_omega,
                target_omega.z,
                PLAYER_ROTATIONAL_ACCELERATION_RAD_PER_SEC_SQ,
                PLAYER_ROTATIONAL_FRICTION,
                PLAYER_ROTATIONAL_SNAP_THRESHOLD_RAD_PER_SEC,
                dt_s,
            );
            world.player.current_turn_omega = smoothed;
            smoothed
        };
        if smoothed_omega.abs() > f32::EPSILON {
            let new_heading = normalize_heading(heading + smoothed_omega * dt_s);
            pose.rotation = Quaternion::from_heading(new_heading);
        }
        let body_id = SpatialBodyId::LocalPlayer(world.player.guid);
        let on_contact = !world.player.is_airborne;
        // (Interp cap `interp_max_speed` hoisted above the F10 chain
        // call — same value; nothing between mutates the managers or
        // capabilities.) F10: while the chain owns the frame
        // (`chain.is_some()`) this split interp step is SKIPPED — the
        // chain already advanced the window, chained the constraint
        // and drained; running it again would double-book both.
        let pose = if on_contact && chain.is_none() {
            let snapped_z = pose.coords.z;
            // Physics-parity 2026-07-03 (dossier A F8): the state-layer
            // wrapper routes a drain-applied velocity into the player's
            // split store via the retail set_velocity entry.
            match world.step_local_force_position(body_id, dt_s, interp_max_speed, on_contact) {
                InterpStep::Progressed { mut pose } | InterpStep::Completed { mut pose } => {
                    pose.coords.z = snapped_z;
                    pose
                }
                _ => pose,
            }
        } else {
            pose
        };

        // A2-P3 (2026-06-12, W3+ S9) — LOCAL sticky step, AFTER interp,
        // BEFORE the runtime write-back (retail chain interp → sticky →
        // constraint, acclient.c:388287-388304). NO contact gate —
        // retail sticky has none (:388519-388601); the airborne arm is
        // safe because sticky reads THIS tick's working `pose`, not the
        // stale `body.pose` (spec S9 §3 L3 step 2; airborne-swing edge
        // flagged for the eye-test list, OPEN Q5). Speed input is the
        // RAW manual run speed (NOT the `* 2.0` interp value) — sticky
        // applies its own `* 5.0` / floor-15 model inside
        // `adjust_offset` (:388569-388579). Z stays with this tick's
        // value (sticky z is zeroed by construction, :388557 — the
        // grounded floor-snap carve-out is preserved). F10: skipped on
        // chain-owned frames (the chain ran sticky's use_time + pull
        // pre-transition).
        let pose = if USE_STICKY_MANAGER && chain.is_none() {
            let sticky_speed = capabilities.resolved_manual_run_speed();
            match world.scene.step_local_sticky(pose, dt_s, sticky_speed) {
                LocalStickyStep::Stepped(mut stepped) => {
                    stepped.coords.z = pose.coords.z;
                    stepped.rebucket_outdoor_landblock()
                }
                LocalStickyStep::TimedOut => {
                    // Deferred ACE `ClearTarget → cancel_moveto` — these
                    // tails are `&self`; the next `tick()` consumes it.
                    self.sticky_timeout_pending.set(true);
                    pose
                }
                LocalStickyStep::Inactive => pose,
            }
        } else {
            pose
        };

        // F10 chain tail — the chain-owned frame's side effects:
        // heading writer (sticky over interp node — the offset frame's
        // last writer, :388593-388600 over :389269) applied AFTER the
        // omega turn, the same sticky-wins order the split tail
        // produced; drain SetVelocity → the player's split store (the
        // F8 route mutations.rs applies for the split sites); a
        // recovery blip (SetPosition — retail SetPositionSimple,
        // :389320-389360) adopts the node pose as the frame's final
        // pose, heading included.
        let pose = match chain {
            Some(out) => {
                let mut pose = pose;
                if let Some(rotation) = out.rotation {
                    pose.rotation = rotation;
                }
                if out.sticky_timed_out {
                    // Deferred ACE `ClearTarget → cancel_moveto` — same
                    // deferral as the split sticky arm above.
                    self.sticky_timeout_pending.set(true);
                }
                let mut blip = None;
                for command in out.commands {
                    match command {
                        holtburger_world::spatial::InterpolationCommand::SetPosition(p) => {
                            let delta_m = pose.distance_to(&p);
                            holtburger_world::pose_snap_diag::record(4, delta_m);
                            blip = Some(p);
                        }
                        holtburger_world::spatial::InterpolationCommand::SetVelocity(v) => {
                            world.player.set_velocity(v);
                        }
                    }
                }
                blip.unwrap_or(pose)
            }
            None => pose,
        };

        // TERRAIN-HOP (2026-10-18): the always-on hop detector
        // (`crate::hop_diag`, `__diag.hop`): a grounded slice that ended
        // airborne, or whose feet rose against the drawn terrain. Reads
        // state, decides nothing.
        let _ = crate::hop_diag::observe(crate::hop_diag::slice_from(
            &*world,
            &input,
            &outcome,
            &pose,
            leash_delta,
            dt_s,
            was_airborne,
            lift_off.is_some(),
            transition_ok,
            candidate_moved,
            post_clamp_m,
        ));
        let _ = world.set_local_player_runtime_pose(pose);
    }

    /// F2 follow-on ([`USE_STICKY_IDLE_STEP`]) — the LOCAL sticky step
    /// for a slice no manual-drive arm claimed. Same body as the
    /// manual-slice sticky tail: RAW manual run speed in (sticky
    /// applies its own `x 5.0` / floor-15 model inside `adjust_offset`,
    /// acclient.c:388569-388579), z held at this slice's value (sticky
    /// z is zeroed by construction, :388557), timeout latched for the
    /// next `tick` to drain. NO contact gate — retail sticky has none
    /// (:388519-388601).
    ///
    /// Returns `true` when the pose moved.
    pub(crate) fn step_local_sticky_idle_slice(
        &self,
        world: &mut WorldState,
        dt: Duration,
    ) -> bool {
        if !USE_STICKY_MANAGER || !self.sticky_idle_step_enabled() {
            return false;
        }
        if world.scene.local_sticky_target().is_none() {
            return false;
        }
        let Some(pose) = world.local_player_runtime_pose() else {
            return false;
        };
        let Ok(capabilities) = world.resolve_self_movement_capabilities() else {
            return false;
        };
        let sticky_speed = capabilities.resolved_manual_run_speed();
        match world
            .scene
            .step_local_sticky(pose, dt.as_secs_f32(), sticky_speed)
        {
            LocalStickyStep::Stepped(mut stepped) => {
                stepped.coords.z = pose.coords.z;
                let _ = world.set_local_player_runtime_pose(stepped.rebucket_outdoor_landblock());
                true
            }
            LocalStickyStep::TimedOut => {
                // Deferred ACE `ClearTarget -> cancel_moveto`; the next
                // `tick()` consumes it (the manual-slice twin's shape).
                self.sticky_timeout_pending.set(true);
                false
            }
            LocalStickyStep::Inactive => false,
        }
    }

    /// STICKY-TRANSITION (2026-10-11, [`USE_STICKY_IDLE_TRANSITION`]) — the
    /// drive-less slice with a live sticky target, run through the SAME
    /// per-object pass a manual slice runs: a zero intent (an idle body has
    /// no animation offset) into [`Self::finish_manual_slice_via_transition`],
    /// whose composed `?retailLeash` chain applies the sticky pull BEFORE the
    /// transition (acclient.c:319989-320032 → :388287-388304), keeps the
    /// integrated gravity dz, and lets the transition follow the ground,
    /// collide, land and leave the ground — retail's order. Replaces the
    /// unvalidated [`Self::step_local_sticky_idle_slice`] (z held, no
    /// collision: the hover / sink) whenever the chain is armed.
    ///
    /// Returns `true` when it claimed the slice: the local body is resolved
    /// and the caller must keep it out of the legacy solve (the manual
    /// slice's contract). An airborne player without a drive needs this
    /// pass too. MoveTo waits for contact before supplying its next drive.
    pub(crate) fn step_local_idle_slice_via_transition(
        &self,
        world: &mut WorldState,
        dt: Duration,
    ) -> bool {
        let sticky = world.scene.local_sticky_target().is_some();
        if sticky {
            // The plain fall path must not enable a pull when the user
            // has selected the legacy sticky solver.
            if !USE_STICKY_MANAGER
                || !self.sticky_idle_step_enabled()
                || !self.sticky_idle_transition_enabled()
                || !world.scene.local_retail_leash()
            {
                return false;
            }
        } else if !world.player.is_airborne {
            return false;
        }
        let Some(pose) = world.local_player_runtime_pose() else {
            return false;
        };
        // The last driven slice can cross the edge of the loaded terrain.
        // Keep the unpowered body at its last Z until its floor streams in.
        // The normal transition will then distinguish a slope from a drop.
        if !sticky && !pose.is_indoors() {
            let g = pose.global_coords();
            if world.terrain_height_at(g.x, g.y).is_none() {
                return false;
            }
        }
        let Ok(capabilities) = world.resolve_self_movement_capabilities() else {
            return false;
        };
        let heading = pose.rotation.to_heading();
        // Grounded: the direct-set of the zero intent clears the planar
        // store, exactly as the manual grounded branch does for released
        // keys (`advance_manual_slice_via_transition`).
        if !world.player.is_airborne {
            world.player.current_planar_velocity = Vector3::zero();
        }
        self.finish_manual_slice_via_transition(
            world,
            pose,
            Vector3::zero(),
            heading,
            MotionState::default(),
            &capabilities,
            dt.as_secs_f32(),
        );
        true
    }

    /// A6-T2 test seam + spine helper — whether a Manual drive is the
    /// active drive (the spine's simulation arm needs to know whether
    /// the manual transition driver applies).
    pub(crate) fn has_active_manual_drive(&self) -> bool {
        matches!(
            self.active_drive,
            Some(ActiveDriveState {
                intent: ActiveDriveIntent::Manual(_),
                ..
            })
        )
    }

    /// A6-T1/T2 test seam: install a Manual active drive directly. An
    /// active manual drive implies the post-first-edge autonomy state
    /// (retail `DoMotion` acclient.c:317325), so the latch rises too.
    #[cfg(test)]
    pub(crate) fn set_active_manual_drive_for_test(&mut self, state: MotionState) {
        self.last_move_was_autonomous = true;
        self.active_drive = Some(ActiveDriveState::manual(state, None));
    }

    /// SLOW-RUN test seam: the detector's last incident and count.
    #[cfg(test)]
    pub(crate) fn slow_run_incidents_for_test(
        &self,
    ) -> (u32, Option<crate::slow_run_diag::SlowRunIncident>) {
        (
            self.slow_run.incidents_recorded(),
            self.slow_run.last_incident(),
        )
    }

    /// SLOW-RUN test seam: is the installed manual drive moving forward?
    #[cfg(test)]
    pub(crate) fn manual_drive_forward_for_test(&self) -> Option<ForwardLocomotion> {
        match self.active_drive {
            Some(ActiveDriveState {
                intent: ActiveDriveIntent::Manual(state),
                ..
            }) => state.forward,
            _ => None,
        }
    }

    /// G-7 / F1-6 — the UN-rooted interpreted-intent planar velocity for
    /// the currently held manual drive state. Used by the Jump arm at a
    /// standing-long-jump release: while the charge roots the integrator
    /// (planar store ~0), retail launches with
    /// `get_leave_ground_velocity = get_state_velocity()` — the velocity
    /// the held keys WOULD produce (MotionInterp.cs:654-663). Returns
    /// `None` when no manual intent is active or capabilities are
    /// unavailable (caller falls back to the integrator store).
    pub(crate) fn manual_intent_velocity(&self, world: &WorldState) -> Option<Vector3> {
        let ActiveDriveIntent::Manual(state) = self.active_drive.as_ref()?.intent else {
            return None;
        };
        let pose = world.local_player_runtime_pose()?;
        let heading = pose.rotation.to_heading();
        let capabilities = world.resolve_self_movement_capabilities().ok()?;
        Some(if USE_INTERPRETED_VELOCITY {
            interpreted_velocity_for_state(heading, state, &capabilities)
        } else {
            local_velocity_for_state(heading, state, &capabilities)
        })
    }

    pub(crate) fn current_local_solve_body_input(
        &self,
        world: &WorldState,
    ) -> Option<SolveBodyInput> {
        let guid = world.player.guid;
        if guid == Guid::NULL {
            return None;
        }

        if world.scene.body(SpatialBodyId::LocalPlayer(guid)).is_none()
            && world.player_landblock().is_none()
        {
            return None;
        }

        let body_id = SpatialBodyId::LocalPlayer(guid);
        let pose = world.local_player_runtime_pose()?;
        let (velocity, omega) = match self.active_drive.map(|active| active.intent) {
            Some(ActiveDriveIntent::Manual(state)) => {
                let heading = pose.rotation.to_heading();
                match world.resolve_self_movement_capabilities() {
                    // G-7 / F1-6 — StandingLongJump root mirrors the manual
                    // slice above: zero locomotion, turning allowed.
                    Ok(capabilities) if world.player.standing_long_jump_charge => {
                        (Vector3::zero(), local_omega_for_state(state, &capabilities))
                    }
                    Ok(capabilities) => (
                        local_velocity_for_state(heading, state, &capabilities),
                        local_omega_for_state(state, &capabilities),
                    ),
                    Err(error) => {
                        log::warn!(
                            "manual local solve missing self-movement capabilities: {error}"
                        );
                        (Vector3::zero(), Vector3::zero())
                    }
                }
            }
            _ => (Vector3::zero(), Vector3::zero()),
        };

        Some(SolveBodyInput::velocity(
            body_id,
            pose,
            world
                .runtime_body_view(body_id)
                .map(|body| body.contact)
                .unwrap_or(holtburger_world::ContactState::Unknown),
            velocity,
            omega,
        ))
    }

    fn reconcile_server_controlled_projection(&mut self, world: &WorldState, now: Instant) {
        let Some(projection) = self.server_controlled_projection else {
            return;
        };

        // Track B1 — bounded-age staleness. A MoveToObject install carries
        // no timeout of its own and DRIVES the player every tick, so a
        // dropped terminating Stop/Invalid would otherwise drag the avatar
        // toward a stale target forever. Abandon it past the max age.
        if let Some(installed_at) = self.server_controlled_projection_installed_at {
            if now.saturating_duration_since(installed_at) >= SERVER_PROJECTION_MAX_AGE {
                log::info!(
                    "movement: abandoning stale server-controlled projection (age >= {:?}) target {:?}",
                    SERVER_PROJECTION_MAX_AGE,
                    projection.target_pose
                );
                self.clear_server_controlled_projection();
                return;
            }
        }

        let Some(current_pose) = world.local_player_runtime_pose() else {
            return;
        };

        // Track B1 — landblock divergence. When the player's landblock no
        // longer matches the projection target's block (beyond a one-cell
        // tolerance per axis) the per-frame drive — which only nudges
        // within the target block — can never converge, so CLEAR the
        // projection rather than early-returning and driving toward a
        // stale cross-block target every tick.
        let (cur_lb_x, cur_lb_y) = current_pose.landblock_coords();
        let (tgt_lb_x, tgt_lb_y) = projection.target_pose.landblock_coords();
        let lb_dx = (cur_lb_x as i32 - tgt_lb_x as i32).unsigned_abs();
        let lb_dy = (cur_lb_y as i32 - tgt_lb_y as i32).unsigned_abs();
        if lb_dx > SERVER_PROJECTION_LANDBLOCK_TOLERANCE
            || lb_dy > SERVER_PROJECTION_LANDBLOCK_TOLERANCE
        {
            log::info!(
                "movement: abandoning server-controlled projection on landblock divergence (player {:?} vs target {:?})",
                current_pose.landblock_id,
                projection.target_pose.landblock_id
            );
            self.clear_server_controlled_projection();
            return;
        }

        if current_pose.distance_to(&projection.target_pose) <= 0.05 {
            log::info!(
                "movement: completed server-controlled projection at {:?}",
                projection.target_pose
            );
            self.clear_server_controlled_projection();
        }
    }

    pub(crate) fn record_force_position_sequence(&mut self, force_position_sequence: u16) {
        self.sequence_diagnostics
            .record_force_position_sequence(force_position_sequence);
    }

    pub(crate) fn record_autonomous_position_sequences(
        &mut self,
        teleport_sequence: u16,
        force_position_sequence: u16,
        server_control_sequence: u16,
    ) {
        self.sequence_diagnostics
            .record_autonomous_position_sequences(
                teleport_sequence,
                force_position_sequence,
                server_control_sequence,
            );
    }

    pub(crate) fn record_server_control_sequence(&mut self, server_control_sequence: u16) {
        self.sequence_diagnostics
            .record_server_control_sequence(server_control_sequence);
    }

    /// A13-W1 (2026-06-11, unification survey): SINGLE consumption site
    /// for the self-movement sequence `WorldEvent`s the canonical world
    /// handlers emit (`SelfServerControlledMotion` /
    /// `SelfUpdatePosition` / `SelfAutonomousPosition`). The native
    /// runtime (`client/messages.rs::handle_world_events`) and the wasm
    /// recv loop (`?wireStatePacks=stage1` routed path) both call THIS
    /// function, so the sequence-diagnostics records can never drift
    /// between the two targets again (the exact "fix lands in cli,
    /// regresses in wasm" class the survey's §3 row 3 documents).
    ///
    /// Retail analog: both C2S position packs echo the SAME
    /// `CPhysicsObj::update_times[4/5/6/8]` quartet captured at receive
    /// time (`CommandInterpreter::SendMovementEvent`
    /// acclient.c:718175-718187, `SendPositionEvent` :718225-718239).
    /// Our authoritative quartet copy lives on `world.player` (written
    /// by `holtburger_world::player::mutations`); these records feed
    /// the [`MovementSequenceDiagnostics`] observability mirror only.
    ///
    /// NOTE: the native runtime's `SelfServerControlledMotion` follow-on
    /// (`simulation.handle_server_controlled_movement`) and the F2-3
    /// deferred-LoginComplete trigger stay with their owners — this
    /// helper owns ONLY the sequence records both targets share.
    pub(crate) fn apply_self_movement_world_events(
        &mut self,
        events: &[holtburger_world::WorldEvent],
    ) {
        use holtburger_world::WorldEvent;
        for event in events {
            match event {
                WorldEvent::SelfServerControlledMotion { data, .. } => {
                    self.record_server_control_sequence(data.server_control_sequence);
                    // USE_CAST_MOVE — the retail wire-latch write
                    // (`SmartBox::SetObjectMovement`, acclient.c:311185-
                    // 311193): EVERY accepted self motion that unpacks
                    // stamps the latch with the message's autonomous flag
                    // — GENERAL, no gesture classification (the old
                    // window's classifier missed shapes and let held-W
                    // drive through casts). Cast windups/gestures,
                    // FinishCast's returning Ready, and MoveTo/TurnTo
                    // directives all rightly take interpreted control;
                    // the emit gate (handlers/player.rs, accepted &&
                    // !is_autonomous) makes this a LOWER-only write.
                    self.note_server_authored_motion(data.is_autonomous);
                    // SLOW-RUN detector context: when, and at what run rate
                    // (ACE's `HandleRunRateUpdate` re-sends the player's own
                    // run non-autonomously, Player.cs:975).
                    self.last_server_motion_at = Some(Instant::now());
                    self.last_server_motion_rate = match &data.data {
                        holtburger_protocol::messages::movement::MovementTypeData::Invalid(
                            invalid,
                        ) if invalid.state.forward_command
                            == Some(InterpretedMotionCommand::RUN_FORWARD) =>
                        {
                            invalid.state.forward_speed.unwrap_or(1.0)
                        }
                        _ => f32::NAN,
                    };
                }
                WorldEvent::SelfUpdatePosition {
                    force_position_sequence,
                    ..
                } => {
                    self.record_force_position_sequence(*force_position_sequence);
                    // SLOW-RUN detector context: the echo that re-arms the
                    // local leash (acclient.c:145209).
                    self.last_self_position_echo_at = Some(Instant::now());
                }
                WorldEvent::SelfAutonomousPosition {
                    teleport_sequence,
                    force_position_sequence,
                    server_control_sequence,
                } => {
                    self.record_autonomous_position_sequences(
                        *teleport_sequence,
                        *force_position_sequence,
                        *server_control_sequence,
                    );
                }
                _ => {}
            }
        }
    }

    /// A3-D3 (2026-06-12): sibling of
    /// [`Self::apply_self_movement_world_events`] — consume the
    /// movement-event stream into the per-entity `MovementManager`
    /// registry (the `unpack_movement` Stage-3 semantics). Called from
    /// BOTH the native event pass (`client/messages.rs::
    /// handle_world_events`) and the wasm `?wireStatePacks=stage1`
    /// consumption site — one path, the A13 rule. Gated by the
    /// default-off [`USE_UNPACK_MOVEMENT_SEMANTICS`] const: flag-off,
    /// this is a no-op and the registry never allocates.
    ///
    /// Lanes:
    /// - `EntityMovementEvent` — remote entities, unconditional
    ///   per-message (retail preamble semantics);
    /// - `SelfServerControlledMotion` — the local player, structurally
    ///   gated accepted-&&-!autonomous at the emit site
    ///   (handlers/player.rs:96-107) so an ACE echo of the player's own
    ///   autonomous motion never runs the preamble (spec §3a.2, OPEN
    ///   QUESTION 1: a deliberate, documented deviation from retail's
    ///   unconditional preamble). A3-D3 driver (M4.3): the local event
    ///   now carries the REAL `target_exists` + case-6 target dims
    ///   resolved at the emit site (the old `false` placeholder is
    ///   closed).
    /// - `EntityDespawned` — registry prune.
    pub(crate) fn apply_movement_world_events(&mut self, events: &[holtburger_world::WorldEvent]) {
        if !USE_UNPACK_MOVEMENT_SEMANTICS {
            return;
        }
        self.apply_movement_world_events_ungated(events);
    }

    /// The registry prune for the frame spine's World phase
    /// (`tick_spine::tick_frame`). The liveness sweep inside `world.tick()`
    /// is the ONLY `EntityDespawned` emitter (`ObjectDelete` just marks the
    /// entity), and its events never reached
    /// [`Self::apply_movement_world_events`], which is fed message-path
    /// events only — so the registry's `EntityDespawned` arm never ran:
    /// every remote mover ever seen kept its `MovementManager`, walked by
    /// the per-tick completion pump and `drive_remote_movetos`, and a MoveTo
    /// armed on a destroyed guid survived to steer the guid's next occupant.
    /// Retail `CObjectMaint::UseTime` (acclient.c:310246-310278) destroys
    /// the object outright. The local player's entry is kept: its state
    /// (player-controlled flag, pending motions) must outlive an
    /// explicit-delete + re-create of its entity.
    pub(crate) fn prune_swept_movement_managers(
        &mut self,
        events: &[holtburger_world::WorldEvent],
        local_player: Guid,
    ) {
        if !USE_UNPACK_MOVEMENT_SEMANTICS {
            return;
        }
        for event in events {
            if let WorldEvent::EntityDespawned(guid) = event {
                if *guid != local_player {
                    self.movement_managers.remove(guid);
                }
            }
        }
    }

    /// The gate-free body of [`Self::apply_movement_world_events`] —
    /// split out so the Lane-A unit tests can exercise the registry
    /// while the const ships default-off (the spec's "land flag-off
    /// with these green" rule).
    pub(crate) fn apply_movement_world_events_ungated(
        &mut self,
        events: &[holtburger_world::WorldEvent],
    ) {
        for event in events {
            match event {
                WorldEvent::EntityMovementEvent {
                    guid,
                    data,
                    target_exists,
                    object_radius,
                    object_height,
                } => {
                    let manager = self.movement_managers.entry(*guid).or_default();
                    let _effects = manager.apply_unpacked_movement(
                        data,
                        *target_exists,
                        *object_radius,
                        *object_height,
                    );
                }
                WorldEvent::SelfServerControlledMotion {
                    data,
                    target_exists,
                    object_radius,
                    object_height,
                } => {
                    // A3-D3 driver (M4.3): the local lane now carries
                    // the REAL target_exists + dims (the documented
                    // `false` placeholder is closed).
                    // USE_SLIDE_CAST — capture the held manual
                    // sidestep/turn BEFORE the manager borrow (normal
                    // form: signed unit speed, negative = left).
                    // Step 5 (verdict §3.3): flag-on, the persist knob
                    // is the INTERPRETER's `slidecast_persist` config
                    // (the `?slideCast` alias, seeded at construction);
                    // the legacy carrier stays the flag-off predicate.
                    // An unconstructed interpreter (no key edge yet)
                    // falls back to the carrier — same alias source.
                    let slidecast_persist = if self.cmd_interp_enabled() {
                        self.command_interpreter
                            .as_ref()
                            .map_or_else(|| self.slide_cast_enabled(), |i| i.slidecast_persist)
                    } else {
                        self.slide_cast_enabled()
                    };
                    let held = self.last_manual_drive.filter(|_| slidecast_persist);
                    let held_sidestep = held.and_then(|state| state.sidestep).map(|s| match s {
                        SidestepLocomotion::StrafeLeft => -1.0,
                        SidestepLocomotion::StrafeRight => 1.0,
                    });
                    let held_turn = held.and_then(|state| {
                        state.turning.map(|turn| {
                            let magnitude = state.turn_speed.unwrap_or(1.0).abs();
                            match turn {
                                Turn::Left => -magnitude,
                                Turn::Right => magnitude,
                            }
                        })
                    });
                    let manager = self.movement_managers.entry(data.guid).or_default();
                    // Retail weenie vfptr[5] "player-controlled object"
                    // is a STATIC property of the local player
                    // (acclient.c:344411) — install it on the local
                    // registry entry so the autonomous echo-skip
                    // engages; idempotent per-unpack. The remote lane
                    // (EntityMovementEvent) must NOT get this.
                    manager.set_player_controlled(true);
                    let _effects = manager.apply_unpacked_movement(
                        data,
                        *target_exists,
                        *object_radius,
                        *object_height,
                    );
                    // USE_SLIDE_CAST — the held strafe/turn ride
                    // through the General stomp (slidecast; see the
                    // const + `persist_held_manual_axes` docs). Forward
                    // is never persisted — the gesture keeps the slot.
                    if held_sidestep.is_some() || held_turn.is_some() {
                        manager.persist_held_manual_axes(data, held_sidestep, held_turn);
                    }
                }
                WorldEvent::EntityDespawned(guid) => {
                    self.movement_managers.remove(guid);
                }
                _ => {}
            }
        }
    }

    /// A4-Q2 (2026-06-12, W3+ S5) — renderer `AnimationDone` signal:
    /// the wasm `notifyAnimationDone` export lands here. Retail chain:
    /// `AnimDoneHook::Execute` → `CPhysicsObj::Hook_AnimDone` →
    /// `CPartArray::AnimationDone` →
    /// `MotionTableManager::AnimationDone`
    /// (`acclient.c:342336` → `:317087` → `:325080` → `:329873`).
    /// Targets the LOCAL player's queue (the `MovementSystem`-owned
    /// instance the A4-Q1 pump drains); non-local guids are filtered
    /// at the wasm recv arm (per-entity instances are DESIGN Stage-3
    /// scope). Gated by the default-off [`USE_MOTION_TABLE_QUEUE`]
    /// const — flag-off this is a compile-time no-op; flag-on it is
    /// STILL harmlessly inert on an empty queue (the
    /// `acclient.c:329884` head-null guard inside `animation_done`).
    /// Resulting `MotionDone` events ride the EXISTING per-tick pump
    /// drain in [`Self::tick`] — no second drain site.
    pub(crate) fn notify_animation_done(&mut self, success: bool) {
        if !USE_MOTION_TABLE_QUEUE {
            return;
        }
        self.notify_animation_done_ungated(success);
    }

    /// The gate-free body of [`Self::notify_animation_done`] — split
    /// out (the A3-D3 `_ungated` house pattern) so the Lane-A unit
    /// tests can exercise the system-level path while the const ships
    /// default-off.
    pub(crate) fn notify_animation_done_ungated(&mut self, success: bool) {
        self.motion_table_manager.animation_done(success);
    }

    /// A4/SA4F (2026-06-12) — the PER-GUID renderer `AnimationDone`
    /// route (retail has no local-only filter: `AnimDoneHook::Execute`
    /// targets one object's own queue, acclient.c:342336-342338 →
    /// :317087 → :325080-325086 → :329873; the wasm recv-arm local
    /// drop was OUR staging artifact, now retired).
    ///
    /// 1. `is_local` → the existing [`Self::notify_animation_done`]
    ///    (keeps the `USE_MOTION_TABLE_QUEUE` gate + the S9 unstick
    ///    bubble exactly as landed — the system-level instance's
    ///    `MotionDone` events ride the per-tick pump drain).
    /// 2. ALWAYS → the registry [`MovementManager`] for `guid`, when
    ///    one exists. Map-miss is a no-op (despawned guids are pruned
    ///    on `EntityDespawned`), so this half needs no const gate: it
    ///    is inert by construction unless a default-off lane
    ///    (`USE_UNPACK_MOVEMENT_SEMANTICS` wire events / the
    ///    `?wasmPursuit` input lane) created the manager.
    ///
    /// Spec SA4F §6 risk 2 (local dual-instance double-pop): one local
    /// notify reaches BOTH local queues; their enqueue lanes are
    /// disjoint today (rig lane vs lattice spine) and the
    /// acclient.c:329884 head-null guard no-ops the empty one —
    /// unification of the two local instances is the Stage-3 follow-on
    /// (spec §7 OQ-1 fallback: keep both, document). Spec §7 OQ-3
    /// fallback: the registry manager's unstick request is DROPPED
    /// here (remote sticky is the F3-4 JS pin / A2-P3 owner's scope).
    pub(crate) fn notify_animation_done_for(&mut self, guid: Guid, is_local: bool, success: bool) {
        if is_local {
            self.notify_animation_done(success);
        }
        if let Some(manager) = self.movement_managers.get_mut(&guid) {
            let _unstick = manager.animation_done(success);
        }
    }

    /// A4-Q3 (2026-06-12, unification survey) — exit-world drain:
    /// retail cancels (never plays out) every pending one-shot across
    /// an enter/exit-world transition — `CPhysicsObj::exit_world` →
    /// `CPartArray::HandleExitWorld` →
    /// `MotionTableManager::HandleExitWorld` drains the queue with
    /// `AnimationDone(success=0)` and `MovementManager::HandleExitWorld`
    /// drains the interp (acclient.c:322215-322220 → :325128-325136 →
    /// :329940-329947, :339411-339417). Our trigger is `PlayerTeleport`
    /// (the portal/teleport transit — retail routes a portal through
    /// object exit-world into portal space; we model the one
    /// transition), called from BOTH the native recv arm
    /// (`client/messages.rs`) and the wasm recv arm (`lib.rs`) — the
    /// F2-3 dual-site pattern; neither runtime routes `PlayerTeleport`
    /// into the movement world-event pass unconditionally, so the recv
    /// arms own the trigger.
    ///
    /// Routing mirrors [`Self::notify_animation_done_for`] exactly:
    /// 1. `is_local` → the system-level A4-Q1 queue, gated by the
    ///    default-off [`USE_MOTION_TABLE_QUEUE`] const (flag-off this
    ///    half is a compile-time no-op; flag-on the resulting
    ///    `MotionDone(success=0)` events ride the EXISTING per-tick
    ///    pump drain in [`Self::tick`] — no second drain site, the
    ///    A4-Q2 rule).
    /// 2. ALWAYS → the registry [`MovementManager`] for `guid` (its own
    ///    queue + interp, full retail order inside
    ///    `MovementManager::handle_exit_world`). Map-miss is a no-op,
    ///    so this half needs no const gate: inert by construction
    ///    unless a default-off lane created the manager (the SA4F
    ///    precedent). The unstick request is DROPPED: retail's
    ///    `teleport_hook` calls `PositionManager::UnStick` itself
    ///    (acclient.c:322250-322252) — a teleport unsticks by
    ///    construction.
    ///
    /// Empty queues no-op on both routes, so a stray/duplicate call
    /// (e.g. the JS `?mtQueue` cancellation notify landing after this
    /// drain) is harmless (acclient.c:329884 head-null guard).
    pub(crate) fn handle_exit_world_for(&mut self, guid: Guid, is_local: bool) {
        if is_local && USE_MOTION_TABLE_QUEUE {
            self.handle_exit_world_local_ungated();
        }
        if let Some(manager) = self.movement_managers.get_mut(&guid) {
            let _unstick = manager.handle_exit_world();
        }
    }

    /// The gate-free local half of [`Self::handle_exit_world_for`] —
    /// split out (the A3-D3 `_ungated` house pattern) so the Lane-A
    /// unit tests can exercise the system-level drain while the const
    /// ships default-off.
    pub(crate) fn handle_exit_world_local_ungated(&mut self) {
        self.motion_table_manager.handle_exit_world();
    }

    /// A4-Q2 test seam: the local player's pending-animation queue.
    #[cfg(test)]
    pub(crate) fn motion_table_manager_mut(&mut self) -> &mut MotionTableManager {
        &mut self.motion_table_manager
    }

    /// Post-flip diag: the local registry minterp's pending
    /// completion-node count (the `player_motions_pending` seam's queue
    /// term). Read per-tick by the wasm TickMovement arm into the
    /// `movementPendingMotionsDiag` export — live A/B legs assert the
    /// retail enqueue + completion-clock drain with it.
    pub(crate) fn local_registry_pending_motions(&self, local_guid: Guid) -> usize {
        if local_guid == Guid::NULL {
            return 0;
        }
        self.movement_managers
            .get(&local_guid)
            .map_or(0, |manager| manager.pending_motions_len())
    }

    /// WS16 diag (2026-07-12): pack the movement-arbitration snapshot the cast
    /// surface reads (`__diag.cast.movementSnapshot()`). The autonomy latch is
    /// always meaningful; the forward-slot occupancy is the local registry
    /// minterp's interpreted forward slot — a cast gesture parks a Substate
    /// there at zero locomotion (the SLIDECAST mechanism, interp_state.rs:34).
    /// The minterp is lazily created, so occupancy reads `none` until the
    /// player first moves/casts — acceptable for a diagnostic. Bit layout
    /// documented on `lib::CAST_ARBITRATION_DIAG`.
    pub(crate) fn cast_arbitration_diag(&self, local_guid: Guid) -> u32 {
        let mut out: u32 = 0;
        if self.last_move_was_autonomous {
            out |= 0x1;
        }
        if self.cast_move_enabled() {
            out |= 0x2;
        }
        if self.slide_cast_enabled() {
            out |= 0x4;
        }
        // Reach the interpreted forward command exactly as the drive path does
        // (`&minterp.interpreted_state`, system.rs:2831) — the field lives on
        // InterpretedState, NOT on CommandInterpreter.
        let fwd = self
            .movement_managers
            .get(&local_guid)
            .and_then(|manager| manager.motion_interp_ref())
            .and_then(|minterp| minterp.interpreted_state.forward_command);
        let (occ, sub) = match fwd {
            Some(InterpretedForwardCommand::WalkForward) => (1u32, 0u32),
            Some(InterpretedForwardCommand::RunForward) => (2u32, 0u32),
            Some(InterpretedForwardCommand::Substate(cmd)) => (3u32, cmd & 0xffff),
            None => (0u32, 0u32),
        };
        out |= (occ & 0x3) << 4;
        out |= (sub & 0xffff) << 16;
        out
    }

    /// ORACLE (`?moveTelemetry=1`): a per-tick snapshot of the movement
    /// state, for the retail-parity oracle.
    ///
    /// This exists because the parity differ needs the INTERPRETER's own view
    /// of the world, not JS's guess at it. `MovementSystem` is `pub(crate)`
    /// and unreachable from the wasm bundle, and re-deriving gait/hold-key in
    /// JS is precisely the class of duplication that MOVE-F2 was a bug in —
    /// so the honest surface is one forwarder that hands back what the system
    /// actually believes.
    ///
    /// Diagnostics-only: reads state, decides nothing, and is called only
    /// when the flag is on.
    pub(crate) fn movement_telemetry(&self, local_guid: Guid) -> MovementTelemetry {
        let minterp = self
            .movement_managers
            .get(&local_guid)
            .and_then(|manager| manager.motion_interp_ref());
        let interp = self.command_interpreter.as_ref();
        use crate::client::movement_types::{ForwardLocomotion, Gait, SidestepLocomotion, Turn};
        // The LOCAL manual drive. `movement_managers`' motion-interp is fed by
        // the WIRE lane (`unpack_movement`), so for the local player it is
        // `None` unless the server has driven us — which is why every
        // `minterp.*` field below reads null in a normal keyboard capture.
        // `active_drive` is where the local composed drive actually lives.
        let manual = match self.active_drive {
            Some(ActiveDriveState {
                intent: ActiveDriveIntent::Manual(state),
                ..
            }) => Some(state),
            _ => None,
        };
        MovementTelemetry {
            // RAW latch, NOT the gait — see `gait_from_hold_run`.
            hold_run: interp.map(|i| i.hold_run),
            effective_gait: interp.map(|i| match Self::gait_from_hold_run(i.hold_run) {
                Gait::Run => "run",
                Gait::Walk => "walk",
            }),
            drive_kind: self.active_drive.as_ref().map(|d| match d.intent {
                ActiveDriveIntent::Manual(_) => "manual",
                ActiveDriveIntent::Autonomous(_) => "autonomous",
            }),
            drive_gait: manual.map(|s| match s.gait {
                Gait::Run => "run",
                Gait::Walk => "walk",
            }),
            drive_forward: manual.and_then(|s| {
                s.forward.map(|f| match f {
                    ForwardLocomotion::Forward => "forward",
                    ForwardLocomotion::Backstep => "backstep",
                })
            }),
            drive_sidestep: manual.and_then(|s| {
                s.sidestep.map(|f| match f {
                    SidestepLocomotion::StrafeLeft => "left",
                    SidestepLocomotion::StrafeRight => "right",
                })
            }),
            drive_turning: manual.and_then(|s| {
                s.turning.map(|t| match t {
                    Turn::Left => "left",
                    Turn::Right => "right",
                })
            }),
            auto_run: interp.map(|i| i.auto_run),
            run_rate: minterp.map(|m| m.my_run_rate),
            speed_factor: minterp.map(|m| m.current_speed_factor),
            current_style: minterp.map(|m| m.interpreted_state.current_style),
            forward_command: minterp.and_then(|m| match m.interpreted_state.forward_command {
                Some(InterpretedForwardCommand::WalkForward) => Some("walk".to_string()),
                Some(InterpretedForwardCommand::RunForward) => Some("run".to_string()),
                Some(InterpretedForwardCommand::Substate(c)) => Some(format!("substate:{c:#x}")),
                None => None,
            }),
            forward_speed: minterp.map(|m| m.interpreted_state.forward_speed),
            sidestep_speed: minterp.map(|m| m.interpreted_state.sidestep_speed),
            turn_speed: minterp.map(|m| m.interpreted_state.turn_speed),
            raw_current_holdkey: minterp.map(|m| format!("{:?}", m.raw_state.current_holdkey)),
            raw_forward_speed: minterp.map(|m| m.raw_state.forward_speed),
            raw_forward_holdkey: minterp.map(|m| format!("{:?}", m.raw_state.forward_holdkey)),
            pending_motions: self.local_registry_pending_motions(local_guid),
            cast_window_active: self.local_cast_window_active,
            last_move_was_autonomous: self.last_move_was_autonomous,
            // `tick_count` lives on the handle, not here; the forwarder fills it.
            tick_count: 0,
        }
    }

    /// A3-D3 test seam: registry view.
    #[cfg(test)]
    pub(crate) fn movement_manager_for(&self, guid: Guid) -> Option<&MovementManager> {
        self.movement_managers.get(&guid)
    }

    /// A4/SA4F test seam: mutable registry view (enqueue fixtures for
    /// the per-entity `notify_animation_done_for` routing tests).
    #[cfg(test)]
    pub(crate) fn movement_manager_for_mut(&mut self, guid: Guid) -> Option<&mut MovementManager> {
        self.movement_managers.get_mut(&guid)
    }

    /// A13-W1 test seam: expose the last recorded server-control /
    /// force-position sequences so unit tests can assert the shared
    /// consumption helper actually recorded.
    #[cfg(test)]
    pub(crate) fn last_diagnostic_sequences(&self) -> (Option<u16>, Option<u16>, Option<u16>) {
        (
            self.sequence_diagnostics.last_server_control_sequence,
            self.sequence_diagnostics.last_force_position_sequence,
            self.sequence_diagnostics.last_teleport_sequence,
        )
    }

    fn should_send_stop_pulse(&self) -> bool {
        self.server_motion_active
    }

    fn note_server_motion_sent(&mut self, intent: ServerMotionIntent) {
        self.server_motion_active = true;
        self.last_server_motion_intent = Some(intent);
    }

    fn note_transient_motion_sent(&mut self) {
        self.server_motion_active = true;
        self.last_server_motion_intent = None;
    }

    fn note_server_motion_cleared(&mut self) {
        self.server_motion_active = false;
        self.last_server_motion_intent = None;
    }

    async fn execute_motion_state_at(
        &mut self,
        state: MotionState,
        world: &mut WorldState,
        session: &mut dyn ActionSink,
        now: Instant,
    ) -> Result<Vec<WorldEvent>> {
        self.execute_motion_state_with_metadata_at(
            state,
            MovementPacketMetadata::default(),
            world,
            session,
            now,
        )
        .await
    }

    async fn execute_stop_at(
        &mut self,
        now: Instant,
        world: &mut WorldState,
        session: &mut dyn ActionSink,
        metadata: MovementPacketMetadata,
        had_active_local_motion: bool,
    ) -> Result<Vec<WorldEvent>> {
        let state_events = Vec::new();

        if self.should_send_stop_pulse() {
            log::info!(
                "movement: sending stop pulse (had_active_local_motion={}, server_motion_active={})",
                had_active_local_motion,
                self.server_motion_active,
            );
            Self::send_stop_pulse(world, session, metadata).await?;
            self.note_movement_event_sent(now, world);
            if had_active_local_motion {
                self.send_autonomous_position_sync(now, world, session, metadata)
                    .await?;
            }
            self.note_server_motion_cleared();
        }

        Ok(state_events)
    }

    async fn execute_motion_state_with_metadata_at(
        &mut self,
        state: MotionState,
        metadata: MovementPacketMetadata,
        world: &mut WorldState,
        session: &mut dyn ActionSink,
        now: Instant,
    ) -> Result<Vec<WorldEvent>> {
        let state_events = Vec::new();

        if self.should_send_motion_state_pulse(state, metadata.motion_style) {
            log::info!("movement: sending resolved motion pulse state={:?}", state);
            Self::send_motion_state_pulse(world, session, state, metadata).await?;
            self.motion_state_pulses_sent = self.motion_state_pulses_sent.wrapping_add(1);
            self.note_server_motion_sent(server_motion_intent(state, metadata.motion_style));
            self.note_movement_event_sent(now, world);
        }

        Ok(state_events)
    }

    async fn execute_transient_motion_at(
        &mut self,
        intent: TransientMotionIntent,
        world: &mut WorldState,
        session: &mut dyn ActionSink,
        now: Instant,
    ) -> Result<()> {
        let movement_sequence = world.player.next_move_seq();
        let raw_motion_state = raw_motion_state_with_motion_style(
            world,
            RawMotionState {
                commands: vec![MotionItem::new(
                    intent.command,
                    movement_sequence,
                    true,
                    1.0,
                )],
                ..Default::default()
            },
            intent.motion_style,
        );
        Self::send_transient_motion_pulse(world, session, raw_motion_state).await?;
        self.note_transient_motion_sent();
        self.note_movement_event_sent(now, world);
        Ok(())
    }

    async fn execute_snap_facing(
        &mut self,
        now: Instant,
        desired_heading: f32,
        world: &mut WorldState,
        session: &mut dyn ActionSink,
        metadata: MovementPacketMetadata,
    ) -> Result<Vec<WorldEvent>> {
        let normalized_heading = normalize_heading(desired_heading);
        let Some(current_pose) = world.local_player_runtime_pose() else {
            return Ok(Vec::new());
        };
        let current_heading = current_pose.rotation.to_heading();

        log::info!(
            "movement: snap facing from {:.3} rad to {:.3} rad",
            current_heading,
            normalized_heading,
        );

        if signed_heading_delta(current_heading, normalized_heading).abs() <= 1e-4 {
            return Ok(Vec::new());
        }

        let mut next_pos = current_pose;
        next_pos.rotation = Quaternion::from_heading(normalized_heading);
        let world_events = world.set_local_player_runtime_pose(next_pos);

        self.send_autonomous_position_sync(now, world, session, metadata)
            .await?;

        Ok(world_events)
    }

    async fn execute_arrival_pose(
        &mut self,
        now: Instant,
        pose: holtburger_common::position::WorldPosition,
        world: &mut WorldState,
        session: &mut dyn ActionSink,
        metadata: MovementPacketMetadata,
    ) -> Result<Vec<WorldEvent>> {
        log::info!("movement: applying arrival pose {:?}", pose);

        let world_events = world.set_local_player_runtime_pose(pose);
        self.send_autonomous_position_sync(now, world, session, metadata)
            .await?;

        Self::send_stop_pulse(world, session, metadata).await?;
        self.note_movement_event_sent(now, world);
        self.note_server_motion_cleared();

        Ok(world_events)
    }

    async fn execute_autonomous_drive_intent(
        &mut self,
        intent: AutonomousDriveIntent,
        world: &mut WorldState,
        session: &mut dyn ActionSink,
        now: Instant,
    ) -> Result<Vec<WorldEvent>> {
        let world_events = Vec::new();

        if let Some(state) = Self::autonomous_wire_motion_state(world, intent) {
            self.execute_motion_state_with_metadata_at(
                state,
                MovementPacketMetadata::default(),
                world,
                session,
                now,
            )
            .await?;

            return Ok(world_events);
        }

        if self.should_send_stop_pulse() {
            self.execute_stop_at(
                now,
                world,
                session,
                MovementPacketMetadata::default(),
                false,
            )
            .await?;
        }

        Ok(world_events)
    }

    /// R1 outbound-1 (2026-10-08) — retail `SendPositionEvent`'s guard
    /// (acclient.c:718202-718227): the AutonomousPositionPack is built only
    /// when `transient_state` has CONTACT (`& 1`) AND ON_WALKABLE (`& 2`);
    /// otherwise the call is a no-op that stamps nothing. Our analog:
    /// grounded (`!is_airborne`), and — when a contact plane is stored
    /// (retail-ground gate) — that plane is walkable (`N.z >= FloorZ`, the
    /// `SetPositionInternal` rule, acclient.c:322598-322604; an absent plane
    /// is permitted, and `?walkableGround=off` drops the plane half — exactly
    /// the predicate the jump release gate uses). Also quiet while an
    /// arrival placement is pending: holtburger places in the tick, not
    /// synchronously like retail `enter_world`, so a pre-placement pose must
    /// not be the first AP.
    fn position_event_ready(&self, world: &WorldState) -> bool {
        !world.player.is_airborne
            && !world.player.pending_arrival_placement
            && (!self.walkable_landing_ground_enabled()
                || world.player.last_contact_plane.is_none_or(|(plane, _)| {
                    plane.normal.z >= holtburger_world::spatial::FLOOR_Z
                }))
    }

    /// Retail `Plane::operator==` (acclient.c:717723): normals equal per
    /// component within `<= 0.0002`, distances within `< 0.0002`.
    fn retail_plane_eq(a: &holtburger_common::Plane, b: &holtburger_common::Plane) -> bool {
        const EPS: f32 = 0.000_199_999_99;
        (a.normal.x - b.normal.x).abs() <= EPS
            && (a.normal.y - b.normal.y).abs() <= EPS
            && (a.normal.z - b.normal.z).abs() <= EPS
            && (a.d - b.d).abs() < EPS
    }

    /// Physics deep-dive 2026-06-01 (gap 4) — retail
    /// `CommandInterpreter::ShouldSendPositionEvent`
    /// (`acclient.c:718108-718138`) port for the heartbeat gate, window-split
    /// (acclient.c:718121-718132). A cell/landblock change triggers in BOTH
    /// branches. PAST the 1s window (`past_window = true`) it tests
    /// `!Frame::is_equal` — origin + orientation (with our coarser pose
    /// epsilons, see [`AUTONOMOUS_POSE_EPSILON_M`]). WITHIN the window retail
    /// tests only the contact PLANE (`Plane::operator==` against
    /// `last_sent_contact_plane`, :718131).
    ///
    /// Under [`USE_RETAIL_POSITION_EVENT_GATE`] (R1 outbound-1, default):
    /// - no prior send → `true` on BOTH branches (the ctor zeroes
    ///   `last_sent_position.objcell_id`, :717760-717778, so the first
    ///   eligible frame differs by cell);
    /// - in-window → `current_plane` vs the plane recorded at the last send,
    ///   both known and unequal by [`Self::retail_plane_eq`], only under
    ///   [`USE_AP_CONTACT_PLANE_RESEND`]. The old contact-BYTE flip is gone:
    ///   it only ever fired on going airborne, and airborne APs are now
    ///   suppressed outright ([`Self::position_event_ready`]).
    ///
    /// `?apRetailGate=off` restores the pre-2026-10-08 rules: the first send
    /// waits for the past-window branch and the in-window branch re-sends on
    /// a contact-byte flip.
    fn autonomous_pose_changed(
        &self,
        pulse: &AutonomousPositionActionData,
        past_window: bool,
        current_plane: Option<holtburger_common::Plane>,
    ) -> bool {
        if !USE_AUTONOMOUS_POSITION_CHANGE_GATE {
            return true;
        }
        let retail_gate = self.retail_position_event_gate_enabled();

        let Some(last_pose) = self.last_sent_autonomous_pose else {
            if retail_gate {
                // Retail compares against objcell 0 → always a cell change.
                return true;
            }
            // Legacy: only the past-window (Frame) branch establishes the
            // first baseline send; the in-window branch stays quiet until
            // that baseline exists.
            return past_window;
        };

        // Cell / landblock change (`objcell_id != last`) — both branches.
        if pulse.position.landblock_id != last_pose.landblock_id {
            return true;
        }

        if past_window {
            // Past the window: `!Frame::is_equal` — origin component. Same
            // landblock here, so a plain coords distance is the offset.
            if pulse.position.coords.distance(&last_pose.coords) > AUTONOMOUS_POSE_EPSILON_M {
                return true;
            }

            // `!Frame::is_equal` — orientation component.
            let heading_delta = signed_heading_delta(
                last_pose.rotation.to_heading(),
                pulse.position.rotation.to_heading(),
            );
            if heading_delta.abs() > AUTONOMOUS_POSE_HEADING_EPSILON_RAD {
                return true;
            }
        } else if retail_gate {
            // Within the window: contact-plane change only (retail
            // `Plane::operator==`, acclient.c:718131).
            if self.ap_contact_plane_resend_enabled()
                && let Some(last_plane) = self.last_sent_contact_plane
                && let Some(plane) = current_plane
                && !Self::retail_plane_eq(&last_plane, &plane)
            {
                return true;
            }
            // SLOW-RUN 2 (`?apTravelResend`): same landblock here, so the
            // coords distance is the travel since the last AP.
            if self.ap_travel_resend_enabled()
                && pulse.position.coords.distance(&last_pose.coords) > AP_TRAVEL_RESEND_M
            {
                return true;
            }
        } else {
            // Legacy in-window branch: the wire `last_contact` byte
            // (grounded vs airborne) as the contact signal.
            if self.last_sent_autonomous_contact != Some(pulse.last_contact) {
                return true;
            }
        }

        false
    }

    /// Record the pose + contact (byte and stored plane) we just put on the
    /// wire so the next [`Self::autonomous_pose_changed`] compares against
    /// it — retail's `last_sent_position` + `last_sent_contact_plane` stamp
    /// (acclient.c:718242-718245).
    fn note_autonomous_position_sent(
        &mut self,
        pulse: &AutonomousPositionActionData,
        contact_plane: Option<holtburger_common::Plane>,
    ) {
        self.last_sent_autonomous_pose = Some(pulse.position);
        self.last_sent_autonomous_contact = Some(pulse.last_contact);
        self.last_sent_contact_plane = contact_plane;
    }

    async fn maybe_send_autonomous_position_heartbeat(
        &mut self,
        now: Instant,
        world: &WorldState,
        session: &mut dyn ActionSink,
        metadata: MovementPacketMetadata,
    ) -> Result<bool> {
        if !has_autonomous_position_sync_target(world) {
            self.clear_autonomous_position_heartbeat_schedule();
            return Ok(false);
        }
        let retail_gate = self.retail_position_event_gate_enabled();

        // D1-POLL / SEND-3: retail polls ShouldSendPositionEvent EVERY tick
        // (acclient_2013 UseTime:699567) and branches on the 1s window. We poll
        // every movement tick too (the prior code early-returned until the 1s
        // boundary, collapsing retail's two branches and unable to emit a
        // mid-window contact-plane-only re-send). `past_window` is true once
        // the interval since the last send has elapsed; the window resets on
        // each send (refresh_..._schedule == retail last_sent_position_time)
        // and, under the retail gate, on each MoveToState send
        // ([`Self::note_movement_event_sent`], R1 outbound-2).
        // MUST come after B1/D3-SNAP: continuous-poll re-asserts a drifted pose
        // more often, which the force-position snap (now shipped) converges.
        // ACE tolerates this cadence (ACE-CADENCE-1: no inbound anti-flood).
        //
        // On the first tick after acquiring a sync target the window is
        // armed. Under the retail gate (R1 outbound-1) that same tick is
        // still EVALUATED: retail's `last_sent_position` starts at objcell 0,
        // so the first eligible frame sends. Legacy (`?apRetailGate=off`):
        // the first interval is a settle window and nothing is sent yet.
        let next_heartbeat_at = match self.next_autonomous_position_heartbeat_at {
            Some(at) => at,
            None => {
                self.refresh_autonomous_position_heartbeat_schedule(now, world);
                if !retail_gate {
                    return Ok(false);
                }
                now + AUTONOMOUS_POSITION_HEARTBEAT_INTERVAL
            }
        };
        let past_window = now >= next_heartbeat_at;

        // The heartbeat used to be gated on `IsPKType` (FastTick) because
        // our integrator emitted constant-Z poses that ACE physics
        // (`Player_Move.cs::HandleFallingDamage`) interpreted as the
        // player floating above terrain → applied false gravity →
        // impact damage on landing → death walking 10 s after a
        // Holtburg teleport (live-test reproduction 2026-05-08 against
        // tailnet1's Tester with PK status: "5 points of crushing
        // impact damage" → "10 points of massive impact damage" →
        // "You died!").
        //
        // The integrator now snaps pose Z to the cached terrain
        // heightmap before write-back (see
        // `advance_local_pose_for_manual_drive` + the
        // `WorldState::populate_terrain_heights` /
        // `terrain_height_at` cache), so the heartbeat carries a Z
        // that matches ACE's terrain. PK and NPK both fire the
        // heartbeat as before; the gate is no longer needed.

        let Some(pulse) = build_autonomous_position(world, metadata) else {
            self.clear_autonomous_position_heartbeat_schedule();
            return Ok(false);
        };

        // R1 outbound-1: retail `SendPositionEvent` no-ops (and stamps
        // nothing) unless CONTACT && ON_WALKABLE — no mid-air APs; the first
        // grounded tick then sends because nothing was stamped.
        if retail_gate && !self.position_event_ready(world) {
            return Ok(false);
        }

        let contact_plane = world.player.last_contact_plane.map(|(plane, _)| plane);

        // SLOW-RUN (`?apPlaneResend`): the in-window re-send floor — see
        // [`AP_PLANE_RESEND_MIN_GAP`]. Polling continues; the next tick past
        // the floor sends if the plane (or cell) still differs.
        if !past_window
            && (self.ap_contact_plane_resend_enabled() || self.ap_travel_resend_enabled())
            && self
                .last_autonomous_position_sent_at
                .is_some_and(|at| now.saturating_duration_since(at) < AP_PLANE_RESEND_MIN_GAP)
        {
            return Ok(false);
        }

        // Physics deep-dive 2026-06-01 (gap 4) + D1-POLL: window-split
        // position-change gate (retail `ShouldSendPositionEvent`). Skip the
        // send when nothing meaningful changed for this window branch so we
        // don't re-assert a stale/drifted pose. On a skip we do NOT advance the
        // schedule — we keep polling every tick so the moment the pose
        // (past-window) or contact plane (in-window) changes, the next tick
        // sends, instead of waiting for the next 1s boundary.
        if !self.autonomous_pose_changed(&pulse, past_window, contact_plane) {
            return Ok(false);
        }

        session
            .send_action(GameAction::AutonomousPosition(Box::new(pulse.clone())))
            .await?;
        self.heartbeats_sent = self.heartbeats_sent.wrapping_add(1);
        self.last_autonomous_position_sent_at = Some(now);
        self.note_autonomous_position_sent(&pulse, contact_plane);
        // Reset the 1s window from this send (retail last_sent_position_time):
        // the next interval is in-window (contact-plane only) before the
        // past-window (Frame) branch re-engages.
        self.refresh_autonomous_position_heartbeat_schedule(now, world);

        Ok(true)
    }

    pub(crate) async fn send_autonomous_position_sync(
        &mut self,
        now: Instant,
        world: &WorldState,
        session: &mut dyn ActionSink,
        metadata: MovementPacketMetadata,
    ) -> Result<bool> {
        let Some(pulse) = build_autonomous_position(world, metadata) else {
            self.clear_autonomous_position_heartbeat_schedule();
            return Ok(false);
        };

        // R1 outbound-1: every AP sender rides retail `SendPositionEvent`'s
        // CONTACT && ON_WALKABLE guard (stop / snap-facing / arrival /
        // server-controlled syncs and the force-position ack alike). A no-op
        // stamps nothing; the ordinary heartbeat takes over on landing.
        if self.retail_position_event_gate_enabled() && !self.position_event_ready(world) {
            return Ok(false);
        }

        // This is an explicit flush (arrival / drive sync), not the
        // throttled heartbeat — always send. Record the sent pose so
        // the next heartbeat's position-change gate compares against it.
        session
            .send_action(GameAction::AutonomousPosition(Box::new(pulse.clone())))
            .await?;
        self.last_autonomous_position_sent_at = Some(now);
        self.note_autonomous_position_sent(
            &pulse,
            world.player.last_contact_plane.map(|(plane, _)| plane),
        );

        self.refresh_autonomous_position_heartbeat_schedule(now, world);

        Ok(true)
    }

    /// R1 outbound-3 (2026-10-08) — retail `SmartBox::HandleReceivedPosition`
    /// (acclient.c:145125-145249): when our OWN UpdatePosition carries a newer
    /// FORCE_POSITION stamp (ACE z-hack `Player_Tick.cs:488`, PK snapback
    /// `Player.cs:1148`), retail keeps its heading, blips the player and
    /// immediately calls `cmdinterp->SendPositionEvent()` (vfptr[7], flat slot
    /// 22) — one AP at the snapped pose carrying the new sequence. Holtburger
    /// waited up to 1 s for the heartbeat.
    ///
    /// Lane-independent detector: compares `world.player.force_position_sequence`
    /// (the value the wire carries) against the last value seen here, so it
    /// works whichever lane applied the UpdatePosition. One-shot: the sync
    /// rides [`Self::position_event_ready`] (airborne → nothing sent, nothing
    /// kept pending — retail calls `SendPositionEvent` once and the ordinary
    /// gate takes over). Skipped while an arrival placement is pending. A
    /// TELEPORT advance takes retail's `TeleportPlayer` arm instead (no AP);
    /// ACE never bumps the force stamp on a teleport.
    async fn maybe_ack_force_position(
        &mut self,
        now: Instant,
        world: &WorldState,
        session: &mut dyn ActionSink,
    ) -> Result<()> {
        let seq = world.player.force_position_sequence;
        let advanced = matches!(
            self.last_acked_force_position_sequence,
            Some(old) if is_newer_u16(seq, old)
        );
        self.last_acked_force_position_sequence = Some(seq);
        if advanced && !world.player.pending_arrival_placement {
            let _ = self
                .send_autonomous_position_sync(
                    now,
                    world,
                    session,
                    MovementPacketMetadata::default(),
                )
                .await?;
        }
        Ok(())
    }

    fn should_send_motion_state_pulse(
        &self,
        state: MotionState,
        motion_style: MotionStyle,
    ) -> bool {
        if !self.server_motion_active {
            return true;
        }

        self.last_server_motion_intent != Some(server_motion_intent(state, motion_style))
    }

    async fn send_motion_state_pulse(
        world: &WorldState,
        session: &mut dyn ActionSink,
        state: MotionState,
        metadata: MovementPacketMetadata,
    ) -> Result<()> {
        let data = build_move_to_state(
            world,
            build_motion_state_raw_motion_state(world, state, metadata.motion_style),
            metadata,
        );

        session
            .send_action(GameAction::MoveToState(Box::new(data)))
            .await
    }

    async fn send_transient_motion_pulse(
        world: &WorldState,
        session: &mut dyn ActionSink,
        raw_motion_state: RawMotionState,
    ) -> Result<()> {
        let data = build_move_to_state(world, raw_motion_state, MovementPacketMetadata::default());

        session
            .send_action(GameAction::MoveToState(Box::new(data)))
            .await
    }

    async fn send_stop_pulse(
        world: &WorldState,
        session: &mut dyn ActionSink,
        metadata: MovementPacketMetadata,
    ) -> Result<()> {
        let data = build_move_to_state(
            world,
            raw_motion_state_with_motion_style(
                world,
                RawMotionState::default(),
                metadata.motion_style,
            ),
            metadata,
        );

        session
            .send_action(GameAction::MoveToState(Box::new(data)))
            .await
    }
}

/// Wave-1 step 4 — the [`super::command_interpreter::InterpreterSeams`]
/// binding for the live `MovementSystem` (`?cmdInterp=on` lane). Borrows
/// the system + world while the interpreter itself is moved out (the
/// SC-15 borrow split); `drive` accumulates the per-axis
/// DoMotion/StopMotion stream into the ONE `MotionState` the rest of the
/// tick/pose/send machinery consumes.
///
/// Step-5 scoping (PLAN rows; what is LIVE vs still deferred):
/// - sends (row 9, LIVE step 5): `send_move_to_state` queues the
///   composed drive on `pending_cmd_interp_sends`; the tick flushes it
///   through the M1 converter and stamps `note_server_motion_sent`, so
///   the tick's edge-detector stays silent for key-driven edges (one
///   sender per edge). Non-key drive changes (FU-A use_time reclaims)
///   still ride the detector — the same send the legacy FU5 revival
///   produces (retail sends nothing on a use_time reclaim; the extra
///   pulse is the documented lane-shared divergence, benign to ACE).
/// - position-event reads (row 9 heartbeat half): stay stubbed —
///   the autonomous-position heartbeat REMAINS the tick's
///   (`maybe_send_autonomous_position_heartbeat`), per the PLAN's
///   "heartbeat cadence stays with the existing tick in wave 1".
///   `cur_time` stays 0.0 so the interpreter's windowed position gate
///   can never open (ONE heartbeat sender).
struct SystemInterpreterSeams<'a> {
    system: &'a mut MovementSystem,
    world: &'a mut WorldState,
    /// The tick's `now` — the jump-charge clock reads it (row 8:
    /// `commence_jump` → `jump_charge_commence(now, world)`).
    now: Instant,
    /// The composed effective drive (base = the pre-edge effective state;
    /// each dispatched motion rewrites ONE axis — retail
    /// `InterpretedMotionState::ApplyMotion` shape, acclient.c:332759).
    drive: MotionState,
    substate: Option<u32>,
    actions: Vec<super::raw_state::RawAction>,
    /// At least one motion was dispatched (the edge was not silent) — the
    /// caller installs `drive` as the active manual drive iff set.
    dispatched: bool,
}

impl SystemInterpreterSeams<'_> {
    /// Apply one dispatched motion to its axis slot
    /// (`InterpretedMotionState::ApplyMotion`, acclient.c:332759): the
    /// forward-slot commands own/clear the forward axis (Ready and
    /// releases clear); turn/sidestep never touch it; a non-locomotion
    /// substate press contributes zero locomotion.
    fn apply_axis(&mut self, cmd: u32, press: bool) {
        use super::motion_interp::{
            MOTION_READY, MOTION_RUN_FORWARD, MOTION_SIDESTEP_LEFT, MOTION_SIDESTEP_RIGHT,
            MOTION_TURN_LEFT, MOTION_TURN_RIGHT, MOTION_WALK_BACKWARDS, MOTION_WALK_FORWARD,
        };
        match cmd {
            MOTION_WALK_FORWARD | MOTION_RUN_FORWARD => {
                self.drive.forward = press.then_some(ForwardLocomotion::Forward);
            }
            MOTION_WALK_BACKWARDS => {
                self.drive.forward = press.then_some(ForwardLocomotion::Backstep);
            }
            MOTION_READY => {
                // The Ready reset press clears the forward slot and substate.
                self.drive.forward = None;
                self.substate = None;
            }
            MOTION_SIDESTEP_RIGHT => {
                self.drive.sidestep = press.then_some(SidestepLocomotion::StrafeRight);
            }
            MOTION_SIDESTEP_LEFT => {
                self.drive.sidestep = press.then_some(SidestepLocomotion::StrafeLeft);
            }
            MOTION_TURN_RIGHT => {
                self.drive.turning = press.then_some(Turn::Right);
            }
            MOTION_TURN_LEFT => {
                self.drive.turning = press.then_some(Turn::Left);
            }
            _ if cmd & 0x4000_0000 != 0 => {
                // A stored substate (gesture/crouch/sit/sleep…) owns the forward
                // slot at ZERO locomotion (FU6).
                if press {
                    self.drive.forward = None;
                    self.substate = Some(cmd);
                } else if self.substate == Some(cmd) {
                    self.substate = None;
                }
            }
            _ => {}
        }
    }
}

impl super::command_interpreter::InterpreterSeams for SystemInterpreterSeams<'_> {
    fn cur_time(&self) -> f64 {
        0.0 // heartbeat cadence stays with the tick this wave (row 9)
    }
    fn do_motion(&mut self, cmd: u32, params: &MovementParameters) -> u32 {
        // Retail `CPhysicsObj::DoMotion` stamps the autonomy latch
        // (:317325) — row 1: this seam is the lane's only latch raiser.
        self.system.last_move_was_autonomous = true;
        if cmd & 0x1000_0000 != 0 {
            self.actions.push(super::raw_state::RawAction {
                action: cmd,
                speed: params.speed.max(1.0),
                stamp: 0,
                autonomous: true,
            });
            self.dispatched = true;
        } else {
            self.apply_axis(cmd, true);
            self.dispatched = true;
        }
        0
    }
    fn stop_motion(&mut self, cmd: u32, _params: &MovementParameters) {
        self.system.last_move_was_autonomous = true; // :317364
        self.apply_axis(cmd, false);
        self.dispatched = true;
    }
    fn phys_stop_completely(&mut self) {
        // `CPhysicsObj::StopCompletely(player, 1)` — all movement stops;
        // the reclaim's ApplyCurrentMovement re-owns the slots right after.
        self.drive = MotionState {
            gait: self.drive.gait,
            ..MotionState::default()
        };
        self.substate = None;
        self.actions.clear();
        self.world.player.current_planar_velocity = Vector3::zero();
        self.world.player.stop_coasting = None;
        self.world.player.is_sledding = false;
        self.dispatched = true;
    }
    fn stop_interpolating(&mut self) {
        // The FU-A leash drop — the SAME WorldState calls the legacy
        // lane's consume_pending_take_control makes (row 2): control
        // returns to the player and the interpolation queue stops (the
        // leash constraint itself survives — disarm is UnConstrain only).
        self.world.scene.set_local_server_controlled(false);
        self.world.stop_local_player_interpolation();
    }
    fn set_latch(&mut self) {
        self.system.last_move_was_autonomous = true; // :716946
    }
    fn minterp_set_hold_run(&mut self, effective_run: bool) {
        use crate::client::movement_types::Gait;
        self.drive.gait = if effective_run { Gait::Run } else { Gait::Walk };
        // Retail `SetHoldRun` under autonomy applies to the minterp
        // IMMEDIATELY (:716995-996) — the gait change must install even
        // when the edge dispatches no motion (a bare Shift edge), so the
        // session counts as dispatched. Found by the step-5 live A/B
        // smoke: without this, the Shift walk-gait was dropped and W
        // kept the Run gait (`cmd_interp_hold_run_edge_installs_gait`).
        self.dispatched = true;
    }
    fn minterp_is_standing_still(&self) -> bool {
        self.drive.is_locomotion_idle() && self.drive.turning.is_none()
    }
    fn player_forward_command(&self) -> Option<u32> {
        // death-1 (R2 2026-10-08) — retail `PlayerIsDead` reads the
        // INTERPRETED forward command (acclient.c:717695-717705), which
        // only the server's non-autonomous UpdateMotion writes
        // (`PlayerState::server_forward_dead`). Anything but Dead reads
        // as Ready (retail `UnPack`'s default, :333493). `?deadInputGate=off`
        // restores the pre-fix "never Dead here".
        Some(if self.system.local_player_dead_gated(self.world) {
            super::command_interpreter::MOTION_COMMAND_DEAD
        } else {
            super::motion_interp::MOTION_READY
        })
    }
    fn player_has_interp_motion_state(&self) -> bool {
        true
    }
    fn player_has_raw_motion_state(&self) -> bool {
        true
    }
    fn player_motions_pending(&self) -> bool {
        // Post-flip wave (2026-07-03) — the REAL retail gate:
        // `CMotionInterp::motions_pending` (acclient.c:343728), read off
        // the local REGISTRY minterp, whose queue the retail
        // move_to_interpreted_state body now FILLS on every wire stomp
        // (gesture substates/windup actions → 1-anim nodes) and the
        // completion-clock shim / renderer notify DRAINS
        // (`motion_table_manager.rs` module doc — the shim guarantees
        // drainage, so gating here can no longer wedge). The step-5
        // latch proxy (`!last_move_was_autonomous`) is RETIRED: it kept
        // FU-A dormant forever after ANY server-authored motion until a
        // fresh manual edge; the real queue releases the gate when the
        // gesture's authored length elapses — the retail post-anim
        // reclaim of held keys.
        //
        // Two carriers retail doesn't have, kept deliberately: the
        // server-MoveTo projection window and the pose-interpolation
        // stream are OUR directive-stream representations (retail
        // expresses directives through is_moving_to + TakeControl,
        // which the scene mirror only partially carries this wave —
        // see the wire-side control migration follow-up).
        let guid = self.world.player.guid;
        (guid != Guid::NULL
            && self
                .system
                .movement_managers
                .get(&guid)
                .is_some_and(|manager| manager.moveto_motions_pending()))
            || self.system.server_controlled_projection.is_some()
            || self.world.scene.local_player_is_interpolating()
    }
    fn player_is_moving_to(&self) -> bool {
        // Real predicate (step 5): the local registry manager's MoveTo
        // driver OR the server-MoveTo projection window.
        let guid = self.world.player.guid;
        (guid != Guid::NULL
            && self
                .system
                .movement_managers
                .get(&guid)
                .is_some_and(|manager| manager.is_moveto_active()))
            || self.system.server_controlled_projection.is_some()
    }
    fn local_cast_forward_lock_active(&self) -> bool {
        // WS04 (?castHoldReclaim) — the forward lock: flag on + a known
        // local cast chain in flight (JS-stamped) + grounded. The
        // `!is_airborne` gate yields the retail jump reset (LeaveGround
        // re-applies held movement, acclient.c:344457/:344484): a jump
        // mid-cast clears the lock for the airborne window and the landing
        // revives held-W. Default OFF ⇒ always false ⇒ byte-identical to
        // today when the flag is off.
        self.system.cast_hold_reclaim_enabled()
            && (self.system.local_cast_window_active || self.system.cast_request_in_flight())
            && !self.world.player.is_airborne
    }
    fn player_report_exhaustion(&mut self) {
        let guid = self.world.player.guid;
        let inq_run_rate = self.world.player_composed_run_rate();
        if let Some(manager) = self.system.movement_managers.get_mut(&guid) {
            manager.report_exhaustion(self.system.last_move_was_autonomous, inq_run_rate);
        }
    }
    fn player_turn_to_heading(&mut self, _params: &MovementParameters) {
        // command_turn_to_heading is unwired this wave (server/UI turn
        // requests ride the MoveTo driver lane).
    }
    fn player_position_event_ready(&self) -> bool {
        false // heartbeat stays with the tick (row 9)
    }
    fn player_objcell_id(&self) -> u32 {
        0
    }
    fn player_frame_equals(&self, _last: &super::command_interpreter::FrameView) -> bool {
        true
    }
    fn player_contact_plane_equals(&self, _last: &super::command_interpreter::PlaneView) -> bool {
        true
    }
    fn player_position_view(&self) -> super::command_interpreter::PositionView {
        super::command_interpreter::PositionView::default()
    }
    fn player_contact_plane_view(&self) -> super::command_interpreter::PlaneView {
        super::command_interpreter::PlaneView::default()
    }
    fn ui_toggles_run(&self) -> bool {
        // M7: holtburger is run-by-default with Shift=walk — exactly
        // ToggleRun==true; constant until a player-options store exists.
        // ONE source with the F2 base-gait derivation (see the const).
        UI_TOGGLES_RUN
    }
    fn use_mouse_turning(&self) -> bool {
        false // M4: no mouse-look consumer yet
    }
    fn combat_abort_automatic_attack(&mut self) {
        // No client-side combat system exists — the presence gate is
        // permanently closed (P09 pre-hook, impl-side no-op).
    }
    fn commence_jump(&mut self) {
        // Row 8 LIVE (step 5): the interpreter's OnAction case-8 press
        // routes onto the ONE charge clock (zero new clocks). A
        // press-time refusal keeps legacy parity semantics (the charge
        // simply does not arm); surfacing rides the step-5.5 event
        // stream.
        if let Err(refusal) = self.system.jump_charge_commence(self.now, self.world) {
            // Same kind-56 toast the legacy JumpChargeCommence arm
            // surfaces (retail press-time scroll text,
            // acclient.c:408050-408059).
            self.system
                .cmd_interp_events
                .push(CmdInterpEvent::JumpRefused(refusal as u32));
        }
    }
    fn do_jump(&mut self, autonomous: bool) {
        if autonomous {
            // Row 8 LIVE: queue the release for the tick's async flush
            // (`execute_jump_release` sends the Jump pack — seams are
            // sync). Retail: OnAction case-8 release → DoJump(1).
            self.system.pending_cmd_interp_jump_release = true;
        } else {
            // The non-autonomous arm is the dead ADJ-6 server-piloted
            // path (autonomy pinned at 2).
            log::debug!("cmdInterp: DoJump(non-autonomous) suppressed (ADJ-6)");
        }
    }
    fn finish_jump(&mut self) {
        // Row 8 LIVE: the blur/lose-control analog — drop the charge +
        // standstill root without jumping (retail FinishJump,
        // acclient.c:435853-435863).
        self.system.jump_charge_abort(self.world);
    }
    fn send_move_to_state(&mut self) -> bool {
        // Row 9 LIVE (step 5): queue the composed drive for the tick's
        // async flush (seams are sync, `Session::send_action` is not).
        // Retail cadence: every SendMovementEvent that passes its
        // guards emits ONE MoveToState — including an action command's
        // stop_completely + terminal pair. Returning true lets the
        // interpreter stamp its cadence bookkeeping.
        self.system.pending_cmd_interp_sends.push(PendingCmdInterpSend {
            drive: self.drive,
            substate: self.substate,
            actions: std::mem::take(&mut self.actions),
        });
        true
    }
    fn send_autonomous_position(&mut self) -> bool {
        false
    }
    fn send_autonomy_level(&mut self, _level: u32) {}
    fn send_do_movement(&mut self, cmd: u32, _speed: f32, _hold_key: u32) {
        // ADJ-6 dead arm (opcode 0xF61E disabled; autonomy pinned at 2).
        log::debug!("cmdInterp: legacy SendDoMovementEvent({cmd:#x}) suppressed (ADJ-6)");
    }
    fn send_stop_movement(&mut self, cmd: u32, _hold_key: u32) {
        log::debug!("cmdInterp: legacy SendStopMovementEvent({cmd:#x}) suppressed (ADJ-6)");
    }
    fn display_movement_error(&mut self, err: super::command_interpreter::MovementError) {
        log::info!("cmdInterp: movement refusal {err:?}");
    }
    fn display_autorun_status(&mut self, on: bool) {
        log::info!("cmdInterp: AutoRun {}", if on { "ON" } else { "OFF" });
    }
}

/// OpenAC comparison 2026-10-04 (remote motion D5) — the per-frame REMOTE
/// MoveTo pump. Retail runs `MovementManager::UseTime` (acclient.c:339359) →
/// `MoveToManager::UseTime` (:346018) for every object with a MoveTo
/// directive (armed by `MovementManager::unpack_movement` :339492 from
/// UpdateMotion types 6-9 — MoveToObject :345184/:345859, MoveToPosition
/// :345790, TurnToObject :345242, TurnToHeading), so a chasing mob steers
/// toward its target's LIVE pose between the server's position updates
/// (`HandleMoveToPosition` :345577, `HandleTurnToHeading` :345712,
/// `BeginNextNode` :345521, `CheckProgressMade` :344833). The registry
/// already unpacks those directives for remotes; until now nothing stepped
/// them. This feeds each remote manager the same `MoveToView` the local
/// driver builds — pose / contact / interpolation from the remote body,
/// the target's live pose re-resolved per tick (the `HandleUpdateTarget`
/// cadence, :346051) — and hands the steer to the scene, which turns and
/// advances the body (`SpatialScene::set_remote_moveto`). `IsMovingTo()`
/// (:315822 → :339312) rides along as the body's interpolation
/// keep-heading (`MoveOrTeleport` :323492). A sticky arrival installs the
/// remote sticky lane. Ported in spirit from OpenAC
/// `RuntimeRemotePhysicsUpdater` (moveToArmed) / `MoveToManager.cs`; the
/// state machine is holtburger's own retail port (`move_to.rs`).
/// `?remoteMoveTo=off` (scene switch) disables it.
pub(crate) fn drive_remote_movetos(
    managers: &mut HashMap<Guid, MovementManager>,
    world: &mut WorldState,
    now: Instant,
) {
    if !world.scene.remote_moveto_active() {
        return;
    }
    let local = world.player.guid;
    for (&guid, manager) in managers.iter_mut() {
        if guid == local {
            continue;
        }
        let Some((self_pos, on_contact, interpolating)) = world.scene.remote_moveto_view(guid)
        else {
            continue;
        };
        if !manager.is_moveto_active() {
            world.scene.set_remote_moveto(guid, false, None, None);
            // R3 moveto-4: no directive → no node motion (a phase edge to
            // Ready only if the last tick still held one).
            world.scene.note_remote_moveto_motion(guid, 0);
            continue;
        }
        let target_pos = match manager.moveto_directive_target() {
            Some(target) => {
                let pose = world
                    .scene
                    .remote_target_pose(target)
                    .or_else(|| world.entities.get(target).map(|entity| entity.position));
                if pose.is_none() {
                    // Target gone: retail cancels 0x37 (acclient.c:346086).
                    let mut effects = MotionSideEffects::default();
                    let _ = manager.cancel_moveto_with_effects(0x37, on_contact, &mut effects);
                    world.scene.set_remote_moveto(guid, false, None, None);
                    world.scene.note_remote_moveto_motion(guid, 0);
                    continue;
                }
                pose
            }
            None => None,
        };
        let (self_radius, self_height) = world.combat_part_dims(guid);
        let view = MoveToView {
            on_walkable_contact: on_contact,
            self_pos,
            self_radius,
            self_height,
            target_pos,
            motions_pending: manager.moveto_motions_pending(),
            is_interpolating: interpolating,
            now,
        };
        let mut effects = MotionSideEffects::default();
        let out = manager.use_time_moveto(&view, &mut effects);
        let drive = match out.steer {
            Some(MoveToSteer::Walk {
                target,
                away,
                run,
                backwards,
                aux,
                speed,
            }) => {
                let to_target = target.global_coords() - self_pos.global_coords();
                let planar = Vector3::new(to_target.x, to_target.y, 0.0);
                if planar.length_squared() > 1e-6 {
                    // The direct bearing: diagnostics, and the walk heading
                    // of the legacy bearing steer (`?remoteMoveToFacing=off`
                    // / USE_REMOTE_MOVETO_FACING). The default scene walks
                    // along the body's own facing and turns only by `turn`
                    // (R3 moveto-3).
                    let mut heading = Vector3::zero().heading_to(&planar);
                    if away {
                        // The away walk faces away (acclient.c:346224-346239).
                        heading = normalize_heading(heading + std::f32::consts::PI);
                    }
                    Some(holtburger_world::spatial::RemoteMoveToDrive {
                        heading_rad: heading,
                        forward: Some(run),
                        backwards,
                        // R3 moveto-3: the aux turn the state machine holds
                        // (HandleMoveToPosition 20° deadband,
                        // acclient.c:345620-345651); None = run straight.
                        turn: remote_turn_sign(aux),
                        speed,
                    })
                } else {
                    None
                }
            }
            Some(MoveToSteer::Turn {
                heading_deg,
                command,
                speed,
                ..
            }) => Some(holtburger_world::spatial::RemoteMoveToDrive {
                heading_rad: normalize_heading(heading_deg.to_radians()),
                forward: None,
                backwards: false,
                // R3 moveto-2: the node's TurnRight/TurnLeft — the scene turns
                // the motion PAST the node so HandleTurnToHeading's strict
                // `heading_greater` fires (acclient.c:345712) and the
                // `set_heading` snap below lands it.
                turn: remote_turn_sign(command),
                speed,
            }),
            None => None,
        };
        if let Some((target, radius, _height)) = out.stick_to {
            // Sticky-bit arrival → PositionManager::StickTo
            // (acclient.c:345553-345566) on the remote sticky lane, with
            // the same radius sources as the wire install.
            let resolved = world.combat_sticky_radius(target);
            let target_radius = if resolved > 0.0 { resolved } else { radius };
            world
                .scene
                .stick_remote_entity_to(guid, target, self_radius, target_radius);
        }
        world
            .scene
            .set_remote_moveto(guid, manager.is_moveto_active(), drive, out.set_heading);
        // R3 moveto-4 (2026-10-08 follow-ups): the remote rig's animation
        // phase follows the NODE, as retail's does (`_DoMotion`
        // acclient.c:344753 drives the mover's own interp): the scene
        // records an edge when the node motion changes (turn-in-place →
        // run → stop), drained into the JS phase event by the wasm tick.
        // Read from the manager, not the per-slice steer: the steer is
        // absent while the body is airborne (the UseTime contact gate,
        // :346024), but the node still holds its motion on the interp.
        world
            .scene
            .note_remote_moveto_motion(guid, manager.moveto_node_motion());
    }
}

/// R3 moveto-2/3 (2026-10-08) — a MoveTo turn command as the signed turn
/// direction the remote scene realizes: TurnRight (heading increasing,
/// clockwise from above) `+1.0`, TurnLeft `-1.0`, anything else (no aux /
/// not a turn) `None`.
fn remote_turn_sign(command: u32) -> Option<f32> {
    match command {
        super::motion_interp::MOTION_TURN_RIGHT => Some(1.0),
        super::motion_interp::MOTION_TURN_LEFT => Some(-1.0),
        _ => None,
    }
}

#[cfg(test)]
mod tests;
