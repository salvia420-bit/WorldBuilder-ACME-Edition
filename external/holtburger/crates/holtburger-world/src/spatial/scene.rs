use super::{
    AuthoritativeBodySync, BasicSpatialPhysics, BuildingAabbEntry, BuildingId, CellPortalPolygon,
    ContactState, InterpStep, InterpolationCommand, RuntimeSpatialBodyView, SolvedBodyKinematics,
    SpatialBody,
    SpatialBodyId, SpatialPhysics, SpatialSampleMode, SpatialSamplingConfig, StaticAabbEntry,
    physics::PLAYER_CAPSULE_RADIUS,
    physics::sample_mode_for_projection_state,
};
use crate::entity::EntityMotionSnapshot;
use crate::motion::motion_interp::MotionSideEffects;
use crate::motion::move_to::MoveToView;
use crate::motion::movement_manager::UnpackEffects;
use crate::motion::remote_mover::RemoteMover;
use crate::motion::target_voyeur::TargetVoyeur;
use crate::motion::root_motion::{MotionTableRef, RootMotion, root_motion};
use super::remote_transition::{RemoteMovePlan, ResolvedRemoteMove};
use holtburger_dat::file_type::MotionKinematics;
use holtburger_protocol::messages::MovementEventData;
use holtburger_common::position::{METERS_PER_LANDBLOCK, WorldPosition};
use holtburger_common::{Aabb, Frustum, Guid, Triangle, Vector3};
use holtburger_dat::file_type::SkyDesc;
use holtburger_dat::transition::objcell::{CELL_SIZE, lcoord_to_cellid};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use web_time::Instant;

/// Physics deep-dive 2026-06-01 (gap 4) — constrain the local player's
/// integrator working pose toward a sub-snap server force-position
/// instead of fully preserving it.
///
/// `true` (default): on an inbound LOCAL-player force-position in
/// Snapshot mode while mid-simulation, [`SpatialScene::reconcile_
/// authoritative_body`] pulls `body.pose` toward the forced pose by a
/// per-tick capped correction (a single-step constraint pull standing
/// in for retail's `PositionManager::InterpolateTo`/`ConstrainTo`).
/// The next AutonomousPosition heartbeat therefore reports a pose that
/// has converged toward the server, killing the small persistent
/// rubberband instead of re-asserting the drifted pose forever.
///
/// `false`: the pre-2026-06-01 behaviour — the working pose is fully
/// preserved on every Snapshot reconcile and only the JS dead-reckon
/// layer ever converges the avatar. Retained for A/B comparison.
const USE_LOCAL_FORCE_POSITION_CONSTRAINT: bool = true;

/// PORTAL-GRAPH-SPLIT (2026-08-11, batch-D C2) — kill path for the
/// walkable/visible cell-graph split, in the same compile-time A/B shape
/// as [`USE_LOCAL_FORCE_POSITION_CONSTRAINT`] above.
///
/// `true` (default): [`SpatialScene::insert_cell_visible_edge`] writes
/// `visible_cells[]` PVS edges into the RENDER graph only, so
/// physics/camera consumers reading [`SpatialScene::cell_adjacency`] see
/// doorways and nothing else.
///
/// `false`: the PVS feed ALSO writes adjacency, which makes the two
/// graphs edge-for-edge identical and restores the pre-2026-08-11
/// behaviour exactly — every consumer walks the union again, as it did
/// when both feeds shared `insert_cell_portal`. One const, no consumer
/// edits, no re-plumbing of the wasm drain: that is the whole revert.
/// Retained because the split changes where a body may travel, and the
/// 1070 eye pass on interiors is the gate that has not run yet.
const USE_PORTAL_GRAPH_SPLIT: bool = true;

/// COL-27 (2026-07-28): is `cell_id` an ENVCELL (indoor) id? Outdoor land cells
/// occupy the low words `1..=64` (an 8x8 grid per landblock); everything from
/// `0x0100` up is an EnvCell stab, exactly the split retail's
/// `CellManager::UpdateLoadPoint` keys on (`(u16)objcell_id < 0x100`).
///
/// PORTAL-SMALL (2026-08-11, batch-D C7): the range is CLOSED at the top.
/// `0xFFFE`/`0xFFFF` are the AC outdoor-exit SENTINELS a `CellPortal` carries
/// in `other_cell_id` to mean "this door leads to the landscape" — every
/// sentinel test in this file already reads `>= 0xFFFE` — and the block-only
/// `lb|0xFFFF` marker `landblock_key`'s doc calls out for legacy/synthetic
/// poses. Neither is a cell, and neither can ever have geometry, yet the old
/// open-ended `>= 0x100` said yes to both. That mattered at exactly two live
/// sites, both neighbour walks: `current_cell`'s re-seat and
/// `clip_segment_to_cell_space`'s camera resolve would take the sentinel as a
/// candidate cell, ask `cell_contains_point(lb|0xFFFF, …)` and get `false`
/// from the absent-key arm — wasted work that reads as a real test, and one
/// stray `insert_cell_aabb(lb|0xFFFF, …)` away from being a wrong answer.
/// Y offset in global AC world metres for the Dericost continent (`359 * 192.0`).
/// Matches ACE `Vehicle.DericostYOffset` and client `flight_model.js`.
pub(crate) const DERICOST_Y_OFFSET: f32 = 68928.0;

#[inline]
pub(crate) fn is_envcell_id(cell_id: u32) -> bool {
    // Mask Dericost continent bit 15 (0x8000): outdoor cells 0x0001..=0x0040 and
    // 0x8001..=0x8040 both mask to 1..=64 (false); 0xFFFE/0xFFFF sentinels mask to
    // 0x7FFE/0x7FFF (false); 0xFFFD masks to 0x7FFD (true).
    (0x100..=0x7FFD).contains(&(cell_id & 0x7FFF))
}

/// True for Dericost outdoor/block-only IDs (`0xXXYY_8000..=0xXXYY_80FF`),
/// excluding retail indoor EnvCells (`0x0100..=0xFFFD`) and sentinels (`0xFFFE`/`0xFFFF`).
#[inline]
fn is_dericost_outdoor_or_lb(id: u32) -> bool {
    (id & 0x8000) != 0 && (id & 0x7FFF) < 0x0100
}

/// Normalize a cell or landblock ID to its landblock key (`0xXXYY_8000` on Dericost,
/// `0xXXYY_0000` on Dereth).
#[inline]
pub(crate) fn continent_landblock_key(id: u32) -> u32 {
    if is_dericost_outdoor_or_lb(id) {
        id & 0xFFFF_8000
    } else {
        id & 0xFFFF_0000
    }
}

/// The LANDBLOCK part of an ObjCellID — `0xXXYY0000`.
///
/// `WorldPosition::landblock_id` is really the full ObjCellID: outdoor poses
/// carry a derived cell in the low word (`1..=64`), indoor poses an EnvCell stab
/// (`>= 0x0100`), and some legacy/synthetic paths the block-only `0xFFFF`
/// marker. Anything that means "which landblock is this in" has to mask.
#[inline]
pub(crate) fn landblock_key(cell_id: Guid) -> Guid {
    Guid(cell_id.0 & 0xFFFF_0000)
}

/// COL-27 (2026-07-28): do two WORLD-space AABBs overlap (closed intervals on
/// all three axes)? Touching faces count as overlapping — a static flush with a
/// cell boundary must be testable from BOTH sides, which is the whole point of
/// [`SpatialScene::bake_envcell_static_overlap_for_landblock`].
#[inline]
pub(crate) fn aabbs_overlap(a: &Aabb, b: &Aabb) -> bool {
    a.min.x <= b.max.x
        && a.max.x >= b.min.x
        && a.min.y <= b.max.y
        && a.max.y >= b.min.y
        && a.min.z <= b.max.z
        && a.max.z >= b.min.z
}

/// Keep the broad-phase bounds with the triangles they enclose. Render
/// cell bounds can be missing or smaller than the collision geometry.
#[derive(Clone, Debug)]
struct CellPhysicsMesh {
    bounds: Aabb,
    triangles: Vec<Triangle>,
}

impl CellPhysicsMesh {
    fn new(triangles: Vec<Triangle>) -> Self {
        let mut bounds = Aabb::empty();
        for tri in &triangles {
            Self::include(&mut bounds, tri);
        }
        Self { bounds, triangles }
    }

    fn include(bounds: &mut Aabb, tri: &Triangle) {
        bounds.expand_to_include_point(tri.v0);
        bounds.expand_to_include_point(tri.v1);
        bounds.expand_to_include_point(tri.v2);
    }

    fn push(&mut self, tri: Triangle) {
        Self::include(&mut self.bounds, &tri);
        self.triangles.push(tri);
    }
}

/// PORTAL-GRAPH-SPLIT (2026-08-11): append the directed edge `from → to`
/// to one of the two cell graphs, deduping within the source cell's
/// adjacency list. Shared by [`SpatialScene::insert_cell_portal`] (which
/// writes both graphs) and [`SpatialScene::insert_cell_visible_edge`]
/// (render graph only) so the two feeds cannot drift in dedup or COW
/// behaviour.
#[inline]
fn push_cell_edge(graph: &mut Arc<HashMap<u32, Vec<u32>>>, from: u32, to: u32) {
    let entry = Arc::make_mut(graph).entry(from).or_default();
    if !entry.contains(&to) {
        entry.push(to);
    }
}

/// CAM-SEAM (2026-08-02): does the segment `a → b` pass through (or within
/// `radius` of) the world-space polygon `verts`? Used by
/// [`SpatialScene::clip_segment_to_cell_space`] to tell a legitimate doorway
/// exit (crossing a portal polygon that leads outdoors) from a wall/seam
/// escape. Newell-plane crossing test with a `radius` slack on both the
/// plane distance and the in-polygon test (the camera is a sphere, not a
/// point — a sphere brushing the door jamb still fits through the opening).
pub(crate) fn segment_crosses_polygon(
    a: Vector3,
    b: Vector3,
    verts: &[Vector3],
    radius: f32,
) -> bool {
    if verts.len() < 3 {
        return false;
    }
    // Newell's method — robust polygon normal for arbitrary winding.
    let mut normal = Vector3::zero();
    for i in 0..verts.len() {
        let v0 = verts[i];
        let v1 = verts[(i + 1) % verts.len()];
        normal.x += (v0.y - v1.y) * (v0.z + v1.z);
        normal.y += (v0.z - v1.z) * (v0.x + v1.x);
        normal.z += (v0.x - v1.x) * (v0.y + v1.y);
    }
    if normal.length_squared() < 1e-12 {
        return false;
    }
    let normal = normal.normalize();
    let d0 = normal.dot(&(a - verts[0]));
    let d1 = normal.dot(&(b - verts[0]));
    // No plane crossing and neither endpoint within a radius of the plane.
    if d0 * d1 > 0.0 && d0.abs().min(d1.abs()) > radius {
        return false;
    }
    // Point where the segment meets the plane (or the nearest endpoint for
    // a same-side near-touch).
    let p = if (d0 - d1).abs() > 1e-6 {
        let t = (d0 / (d0 - d1)).clamp(0.0, 1.0);
        a + (b - a) * t
    } else if d0.abs() <= d1.abs() {
        a
    } else {
        b
    };
    // 2D containment on the dominant-axis projection, then a radius-slack
    // edge-distance rescue for near-miss crossings.
    let ax = normal.x.abs();
    let ay = normal.y.abs();
    let az = normal.z.abs();
    let project = |v: Vector3| -> (f32, f32) {
        if az >= ax && az >= ay {
            (v.x, v.y)
        } else if ay >= ax {
            (v.x, v.z)
        } else {
            (v.y, v.z)
        }
    };
    let (px, py) = project(p);
    let mut inside = false;
    let mut min_edge_dist_sq = f32::MAX;
    let mut j = verts.len() - 1;
    for i in 0..verts.len() {
        let (xi, yi) = project(verts[i]);
        let (xj, yj) = project(verts[j]);
        if ((yi > py) != (yj > py))
            && (px < (xj - xi) * (py - yi) / (yj - yi) + xi)
        {
            inside = !inside;
        }
        // Distance from (px, py) to edge (i, j) — for the radius slack.
        let ex = xj - xi;
        let ey = yj - yi;
        let el2 = ex * ex + ey * ey;
        let s = if el2 > 1e-12 {
            (((px - xi) * ex + (py - yi) * ey) / el2).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let dx = px - (xi + ex * s);
        let dy = py - (yi + ey * s);
        min_edge_dist_sq = min_edge_dist_sq.min(dx * dx + dy * dy);
        j = i;
    }
    inside || min_edge_dist_sq <= radius * radius
}

/// Physics deep-dive 2026-06-01 (gap 4, multi-pass) — opt-in faithful
/// retail `PositionManager::InterpolateTo` / `ConstrainTo` reconciliation
/// easing curve, DEFAULT-OFF.
///
/// `false` (default, **shipped behaviour unchanged**): on an inbound
/// LOCAL-player force-position the reconcile applies the single-step
/// linear constraint-pull [`constrain_local_pose_toward`] — one capped
/// correction per message. This is the validated, shipped solver path.
///
/// `true` (opt-in, for later validation): the reconcile instead
/// *installs* a stateful per-body interpolator
/// ([`super::RetailForcePositionInterpolator`]) — the 1:1 port of
/// retail's `ConstrainTo` + `InterpolateTo` pair
/// (acclient.c 145210-145218). The integrator then eases `body.pose`
/// toward the forced pose every physics frame via
/// [`SpatialScene::step_force_position_interpolation`], using the retail
/// velocity / duration model (`maxSpeed = get_adjusted_max_speed()*2`,
/// per-frame step capped at `maxSpeed * quantum`, 0.05 m deadband,
/// 5-frame progress window, constraint-leash down-scaling). The single
/// per-message pull is NOT applied in this mode — the per-frame stepper
/// owns convergence.
///
/// NOTE: when this flag is `true`, callers must drive
/// [`SpatialScene::step_force_position_interpolation`] each physics frame
/// for the LOCAL player. That per-frame wiring into the live local-drive
/// integrator (`MovementSystem::advance_local_pose_for_manual_drive`,
/// `crates/holtburger-core/.../movement/system.rs`) is the deferred
/// slice (see this file's header notes / the deep-dive handoff) and is
/// intentionally NOT enabled by default so the shipped solver behaviour
/// stays byte-for-byte identical. The easing curve, the install path and
/// the per-frame stepper are all implemented + unit-tested here so the
/// remaining work is purely the integrator call-site.
const USE_RETAIL_INTERPOLATE: bool = true;

/// Bug-A leash echo gate (2026-07-03) — native baseline for
/// [`SpatialScene::set_leash_echo_gate`]. Gated routine echo
/// `remote_interpolate_to` on `autonomy_level != 2` (Feature 27).
const USE_LEASH_ECHO_GATE: bool = false;

/// Physics deep-dive 2026-06-01 (gap 4) — retail autonomy-blip /
/// constraint-leash distances for the local-player force-position
/// reconcile. Mirrors the decompiled client:
///
/// - **Blip (snap) distance** — `CPhysicsObj::GetAutonomyBlipDistance`
///   (`acclient.c:315...`, ACE `PhysicsObj.cs:545-550`): `100.0` outdoor
///   (cell `< 0x100`), `25.0` indoor for the player. Beyond this the
///   gap is too large to be a small rubberband — it's a routine
///   far-LB UpdatePosition broadcast or a teleport-class correction. We
///   leave the working pose untouched there (the academy-rubberband fix
///   invariant; teleport-class corrections come through the
///   `Reset`/`Suspended` path, not this Snapshot path).
/// - **Constraint-leash start distance** —
///   `CPhysicsObj::GetStartConstraintDistance` (`acclient.c:315885`):
///   `5.0` indoor / `10.0` outdoor for the player. A sub-leash gap is
///   pulled fully to the target this tick (`ConstrainTo` collapsing a
///   small offset); a gap between the leash and the blip is pulled in
///   by at most one leash per reconcile, so it converges over several
///   heartbeats instead of snapping.
/// - **Deadband** — `InterpolationManager` early-outs (and
///   `adjust_offset` calls `NodeCompleted`) once the object is within
///   `0.05 m` of the target (`InterpolationManager.cs:48,209,244`); we
///   leave the working pose untouched inside this band so heartbeats go
///   quiet instead of jittering around the target.
const BLIP_SNAP_DISTANCE_INDOOR_M: f32 = 25.0;
const BLIP_SNAP_DISTANCE_OUTDOOR_M: f32 = 100.0;
const CONSTRAINT_LEASH_INDOOR_M: f32 = 5.0;
const CONSTRAINT_LEASH_OUTDOOR_M: f32 = 10.0;
const RECONCILE_DEADBAND_M: f32 = 0.05;

/// Physics deep-dive 2026-06-08 (track B1) — retail
/// `CPhysicsObj::GetMaxConstraintDistance` (`PhysicsObj.cs`, the player
/// arm): `50.0` outdoor / `20.0` indoor. This is the `ConstrainTo`
/// `max_distance` (the leash CAP), NOT the autonomy-blip snap radius.
///
/// The install path used to (incorrectly) pass the autonomy-blip radius
/// (`BLIP_SNAP_DISTANCE_*` = 100/25) as the interpolator `max` arg, which
/// let the constraint leash scale out to the full snap distance and
/// collapse the gap in effectively one ease — re-introducing the yank.
/// Passing the true `GetMaxConstraintDistance` here keeps the leash
/// bounded so a sub-blip gap eases over several frames instead of
/// snapping. The `if distance > blip` install gate still uses the
/// autonomy-blip radius (100/25) — that cutoff is the academy-rubberband
/// invariant and is intentionally left untouched.
const CONSTRAINT_MAX_INDOOR_M: f32 = 20.0;
const CONSTRAINT_MAX_OUTDOOR_M: f32 = 50.0;

/// A2-P2 (2026-06-12, W3+ S8) — retail `GetAutonomyBlipDistance` for a
/// NON-player object: `20.0` indoor (cellid low word ≥ 0x100), `100.0`
/// outdoor (acclient.c:315861-315880). NOT the player 25/100 pair above
/// (`BLIP_SNAP_DISTANCE_INDOOR_M`); the outdoor value happens to match.
/// The constraint start/max distances are the SAME for player and
/// non-player (acclient.c:315885-315929), so the lattice reuses
/// `CONSTRAINT_LEASH_*` / `CONSTRAINT_MAX_*`.
const REMOTE_BLIP_INDOOR_M: f32 = 20.0;
const REMOTE_BLIP_OUTDOOR_M: f32 = 100.0;

/// A2-P2 — retail's "stop tracking far objects" radius: a remote
/// correction for an object ≥ 96 m from the local player skips the
/// interpolator and hard-sets (`MoveOrTeleport`'s `player_distance`
/// gate, acclient.c:323483-323489).
const REMOTE_INTERP_PLAYER_RADIUS_M: f32 = 96.0;

thread_local! {
    static REMOTE_REST_HEADING: std::cell::Cell<bool> = const { std::cell::Cell::new(true) };
}

/// motion-remote-2 (2026-10-13): `?remoteRestHeading` — a near, on-contact
/// remote wire position within 0.05 m of the body adopts the wire heading
/// unless the body is moving-to (retail `InterpolationManager::InterpolateTo`
/// :389129-389136). Default ON; `=off` is the escape.
pub fn remote_rest_heading_enabled() -> bool {
    REMOTE_REST_HEADING.with(|c| c.get())
}

/// Set the switch for this thread (wasm is single-threaded; each `cargo
/// test` runs on its own thread).
pub fn set_remote_rest_heading(on: bool) {
    REMOTE_REST_HEADING.with(|c| c.set(on));
}

thread_local! {
    static REMOTE_LEASH: std::cell::Cell<bool> = const { std::cell::Cell::new(true) };
}

/// motion-remote-3 (2026-10-13): `?remoteLeash` — the remote
/// `ConstraintManager` leash applies to the object's OWN motion, not only to
/// interpolation, and re-arms after every accepted `MoveOrTeleport` arm
/// (acclient.c:145223-145227, 388287-388304). A remote whose positions stop
/// runs 10 m (5 m indoors) at full speed, then slows to a halt by 50 m
/// (20 m). Default ON; `=off` is the escape.
pub fn remote_leash_enabled() -> bool {
    REMOTE_LEASH.with(|c| c.get())
}

/// Set the switch for this thread (wasm is single-threaded; each `cargo
/// test` runs on its own thread).
pub fn set_remote_leash(on: bool) {
    REMOTE_LEASH.with(|c| c.set(on));
}

thread_local! {
    static REMOTE_SETTLE: std::cell::Cell<bool> = const { std::cell::Cell::new(true) };
}

/// spawnz (2026-10-18): `?remoteSettle` — a GRAVITY creature the server left
/// floating falls onto the floor the scene holds, as retail's own physics
/// drops it. Retail places a created object with PLACEMENT | SLIDE
/// (`SmartBox::HandleCreateObject` → `enter_world`, acclient.c:145993 →
/// :323441 → :323365), the placement transition finds no contact under a
/// floating object (`SetPositionInternal` :322586-322614 → gravity from
/// `calc_acceleration` :317787), and `update_object` → `UpdatePhysicsInternal`
/// integrates the fall every frame (:323081, :317701). ACE moves only objects
/// that move, and its scatter spawn keeps the generator's Z when the drop
/// exceeds `ScatterThreshold_Z` = 10 m (PhysicsObj.cs:1393-1440; the live log
/// holds 771 such spawns 10–67 m up). Default ON; `=off` is the escape.
pub fn remote_settle_enabled() -> bool {
    REMOTE_SETTLE.with(|c| c.get())
}

/// Set the switch for this thread (wasm is single-threaded; each `cargo
/// test` runs on its own thread).
pub fn set_remote_settle(on: bool) {
    REMOTE_SETTLE.with(|c| c.set(on));
}

/// spawnz: the per-landblock collision parts a settle waits for (see
/// [`SpatialScene::mark_landblock_collision_part`]). The wasm marks each after
/// its populate export queued that part's geometry.
pub const LANDBLOCK_COLLISION_BUILDINGS: u8 = 0b01;
/// The landblock's outdoor statics (`populateStaticsAabbsForLandblock`).
pub const LANDBLOCK_COLLISION_STATICS: u8 = 0b10;
const LANDBLOCK_COLLISION_ALL: u8 = LANDBLOCK_COLLISION_BUILDINGS | LANDBLOCK_COLLISION_STATICS;

/// spawnz: the deepest drop a settle starts. A body higher than this above
/// every floor the scene holds is left alone (likely standing on something
/// the scene does not hold). Not retail (retail holds every floor); the
/// highest ACE scatter float in the live log is 67.3 m.
const REMOTE_SETTLE_MAX_DROP_M: f32 = 100.0;

/// motion-remote-3 — `ConstrainTo(object, &object->m_position, start, max)`
/// after an accepted remote `MoveOrTeleport` (acclient.c:145223-145227): the
/// running offset starts at zero, and start/max come from the object's OWN
/// cell after the arm (`GetStart/MaxConstraintDistance` read
/// `m_position.objcell_id`, :315885-315929 — 10/50 outdoor, 5/20 indoor).
/// The leash is held across interp completion as retail's is.
fn rearm_remote_leash(body: &mut SpatialBody) {
    let (start, max) = if body.pose.is_indoors() {
        (CONSTRAINT_LEASH_INDOOR_M, CONSTRAINT_MAX_INDOOR_M)
    } else {
        (CONSTRAINT_LEASH_OUTDOOR_M, CONSTRAINT_MAX_OUTDOOR_M)
    };
    body.position_manager.set_hold_leash(true);
    body.position_manager.remote_constrain_to(0.0, start, max);
}

/// motion-remote-3 — the leash's factor on a remote's root motion this
/// slice. Retail runs `ConstraintManager::adjust_offset` on the whole offset
/// frame, the part array's root motion included (`PositionManager::
/// adjust_offset` acclient.c:388287-388304, called from
/// `UpdatePositionInternal` :320027-320030); the physics velocity (a landing
/// slide) is integrated afterwards and is never leashed. Contact as the
/// interp gate reads it.
fn remote_leash_scale(body: &SpatialBody) -> f32 {
    let on_contact = body.remote_arc.is_none() && body.last_wire_contact != Some(false);
    body.position_manager.constraint.preview_scale(on_contact)
}

/// OpenAC comparison 2026-10-04 (remote motion D7) — `PhysicsGlobals::gravity`
/// (acclient.c:45824), applied by `calc_acceleration` (:317787) to a GRAVITY
/// object that is not in contact on walkable ground.
const REMOTE_ARC_GRAVITY: f32 = -9.8;
/// D7: `UpdatePhysicsInternal`'s velocity clamp (acclient.c:317740-317747).
const REMOTE_ARC_MAX_VELOCITY: f32 = 50.0;
/// D7: `UpdatePhysicsInternal` zeroes a velocity slower than 0.25 m/s
/// (acclient.c:317750-317755).
const REMOTE_MIN_VELOCITY: f32 = 0.25;
/// D7: `DEFAULT_FRICTION` (acclient.c:40377), the per-object `friction` every
/// CPhysicsObj starts with (:319549); `calc_friction` decays a walkable
/// body's velocity by `pow(1 - friction, quantum)` (:316151).
const REMOTE_FRICTION: f32 = 0.95;
/// D7: `DEFAULT_ELASTICITY` (acclient.c:40378, :319546) — the landing bounce
/// `handle_all_collisions` applies to the normal component (:321865-321886).
const REMOTE_ELASTICITY: f32 = 0.05;
/// D7: `calc_friction` leaves a velocity whose normal component is at least
/// this alone (acclient.c:316140).
const REMOTE_FRICTION_NORMAL_CUTOFF: f32 = 0.25;
/// D7 safety cap (s) on an arc that never meets a floor. Not retail (retail
/// has a real collision sweep); it only stops a body hanging in the air.
const REMOTE_ARC_MAX_S: f32 = 4.0;

/// RUSTCRATES-1 — a settle fall's own cap: its free-fall time from rest plus
/// a margin, never below the D7 cap. 4 s carries only ~78 m of fall from
/// rest, so a 78-100 m settle (inside `REMOTE_SETTLE_MAX_DROP_M`) used to
/// snap its last metres to the floor in one slice.
fn remote_settle_arc_max_s(drop: f32) -> f32 {
    ((2.0 * drop / -REMOTE_ARC_GRAVITY).sqrt() + 0.5).max(REMOTE_ARC_MAX_S)
}
/// D7 stopgap: a body standing more than this above every floor we can
/// sample stands on geometry we cannot sample (a static such as a dock —
/// static physics BSPs are not floor-probed here); its root motion keeps
/// its height instead of dropping it.
const REMOTE_UNKNOWN_FLOOR_M: f32 = 0.3;

/// R3 moveto-3 (2026-10-08) — native baseline for
/// [`SpatialScene::set_remote_moveto_facing_enabled`]. `true`: a remote
/// MoveTo walk advances along the body's OWN facing (retail moves the object
/// by its RunForward/WalkForward motion in its local frame,
/// `CSequence::apply_physics`) and turns only by the aux turn the
/// MoveToManager holds outside its 20° deadband (`HandleMoveToPosition`,
/// acclient.c:345577-345651); the D5 turn idles while an interpolation node
/// owns the offset (`InterpolationManager::adjust_offset` replaces the whole
/// offset with `keep_heading`, :389178). `false`: the pre-R3 bearing steer
/// (translation along the direct bearing, continuous turn toward it). Not
/// URL-plumbed: a `?remoteMoveToFacing=off` escape needs a lib.rs parse fn
/// plus this setter at the login/lifecycle world construction.
const USE_REMOTE_MOVETO_FACING: bool = true;

/// NPC-facing fix (2026-10-11) — native baseline for
/// [`SpatialScene::set_remote_moveto_begin_enabled`] (`?remoteMoveToBegin`,
/// `=off` escape). Retail begins a MoveTo / TurnTo inside the
/// `unpack_movement` that arms it: `MoveToManager::TurnToHeading` /
/// `MoveToPosition` run `BeginNextNode` at once (acclient.c:345954,
/// :345790), and a targeted form gets its target's first answer
/// synchronously (`TargetManager::SetTarget` → `AddVoyeur` →
/// `SendVoyeurUpdate`, :328574 / :328300 / :328092 → `TurnToObject_Internal`
/// / `MoveToObject_Internal` → `BeginNextNode`), so a turn's TurnRight is on
/// the interp before the frame moves the object. The spine stepped the mover
/// only after the next slice's move, so every remote turn ran a slice late —
/// and ACE times an NPC's next emote to the table turn rate
/// (`Creature.GetRotateDelay`, Creature_Navigation.cs), whose motion's unpack
/// cancels the turn (`cancel_moveto`, :339518) a slice short of the player.
const USE_REMOTE_MOVETO_BEGIN: bool = true;

/// Melee lane (2026-10-18) — native baseline for
/// [`SpatialScene::set_sticky_live_target_enabled`] (`?stickyLiveTarget`,
/// `=off` escape). Retail's `StickyManager::adjust_offset` pulls toward the
/// sticky target's LIVE position — `CPhysicsObj::GetObjectA(target_id)` →
/// its `m_position` — and reads the stashed `target_position` only when the
/// object is gone (acclient.c:388544-388547); ACE
/// (`StickyManager.adjust_offset`: `target == null ? TargetPosition :
/// target.Position`) and OpenAC (`GetRelationshipTarget`) port the same. Our
/// local stash is the wire pose (the last UpdatePosition, `entity_poses`), so
/// a monster that moved on our screen since — the spine's body, which is what
/// the client draws — pulled the attacker to where it had been.
const USE_STICKY_LIVE_TARGET: bool = true;

/// R3 moveto-2 (2026-10-08) — how far past a MoveTo turn node the remote D5
/// turn carries the body (rad, ≈0.057°). Retail turns the TurnRight/TurnLeft
/// motion with no stop at the node and completes the node on OVERSHOOT
/// (`HandleTurnToHeading` → strict `heading_greater`, acclient.c:345712,
/// :344715), then snaps (`set_heading`). The old clamp landed exactly on the
/// node, so the f32 heading round trip (~1e-5°) fell on either side and a
/// miss never completed — the node stalled forever. Well above that noise;
/// the pump's snap removes the overshoot on its next tick.
pub(crate) const REMOTE_MOVETO_TURN_OVERSHOOT_RAD: f32 = 1.0e-3;

/// R3 moveto-5 — a drive's `MovementParameters.speed`, finite and positive,
/// else the ctor default 1.0.
fn remote_moveto_speed(drive: &super::RemoteMoveToDrive) -> f32 {
    if drive.speed.is_finite() && drive.speed > 0.0 {
        drive.speed
    } else {
        1.0
    }
}

/// R3 moveto-3/5 — the body-local forward velocity (m/s along the facing) of
/// a remote MoveTo walk drive: RunForward 4.0 × run rate, WalkForward 3.12
/// (the `get_state_velocity` constants), both × `MovementParameters.speed`
/// (`_DoMotion` → `adjust_motion` → `apply_run_to_command`,
/// acclient.c:344753, :343746, :343439); WalkBackwards is WalkForward ×
/// −0.65 (× run rate under a Run hold key, which keeps it WalkForward).
fn remote_moveto_forward_speed(drive: &super::RemoteMoveToDrive, run: bool, my_run_rate: f32) -> f32 {
    let speed = remote_moveto_speed(drive);
    if drive.backwards {
        -0.65 * 3.12 * speed * if run { my_run_rate } else { 1.0 }
    } else if run {
        4.0 * my_run_rate * speed
    } else {
        3.12 * speed
    }
}

/// R3 moveto-2/3 — this slice's D5 heading change (rad; + = heading
/// increasing = TurnRight) for a remote MoveTo `drive`, from the body's
/// `current` heading and the slice's `max_step` (rate × quantum).
/// - Turn node with its command (`forward: None`, `turn: Some(s)`): turn in
///   the command direction until just past the node
///   ([`REMOTE_MOVETO_TURN_OVERSHOOT_RAD`]), then HOLD until the pump sees
///   the overshoot and snaps (never an unbounded spin).
/// - Walk under the facing steer: the aux turn motion at the full rate
///   (`turn: Some(s)`); nothing inside the deadband (`None`).
/// - Otherwise (legacy bearing steer, or a turn node with no command): the
///   shortest-arc clamp toward `heading_rad`.
pub(crate) fn remote_moveto_turn_delta(
    drive: &super::RemoteMoveToDrive,
    current: f32,
    max_step: f32,
    facing: bool,
) -> f32 {
    use std::f32::consts::{FRAC_PI_2, PI, TAU};
    match (drive.forward, drive.turn) {
        (None, Some(sign)) => {
            // Remaining angle in the command direction, folded to
            // (−π/2, 3π/2]: just past the node reads slightly negative; a
            // node ~180° away (BeginTurnToHeading's TurnRight edge) still
            // turns forward.
            let r = ((drive.heading_rad - current) * sign).rem_euclid(TAU);
            let remaining = if r > TAU - FRAC_PI_2 { r - TAU } else { r };
            if remaining <= -0.5 * REMOTE_MOVETO_TURN_OVERSHOOT_RAD {
                0.0
            } else {
                sign * (remaining + REMOTE_MOVETO_TURN_OVERSHOOT_RAD).min(max_step)
            }
        }
        (Some(_), Some(sign)) if facing => sign * max_step,
        (Some(_), None) if facing => 0.0,
        _ => {
            let mut diff = (drive.heading_rad - current) % TAU;
            if diff > PI {
                diff -= TAU;
            } else if diff < -PI {
                diff += TAU;
            }
            diff.clamp(-max_step, max_step)
        }
    }
}

/// D7: clear a remote body's arc (hit ground / hard set), recording the
/// hit-ground edge. Retail `CMotionInterp::HitGround` (acclient.c:344429)
/// re-applies the current movement, which hands locomotion back to the
/// motion (our D1 root motion); the physics velocity is left to the caller
/// (a landing keeps the bounced velocity and slides it out under friction,
/// a hard set zeroes it).
/// MoveTo refactor phase E (2026-10-10) — the speed the rig plays a MoveTo
/// node's motion at, read off the mover's interp after the node's
/// `_DoMotion` (`adjust_motion` already folded in `params.speed`, the run
/// rate and the run hold key's turn ×1.5). WalkBackwards rides the interp as
/// WalkForward × −0.65; the rig re-applies that rewrite itself, so its speed
/// is handed back un-scaled.
fn node_phase_speed(state: &crate::motion::interp_state::InterpretedState, motion: u32) -> f32 {
    use crate::motion::motion_interp::{
        BACKWARDS_FACTOR, MOTION_RUN_FORWARD, MOTION_TURN_LEFT, MOTION_TURN_RIGHT,
        MOTION_WALK_BACKWARDS, MOTION_WALK_FORWARD,
    };
    let speed = match motion {
        MOTION_RUN_FORWARD | MOTION_WALK_FORWARD => state.forward_speed.abs(),
        MOTION_WALK_BACKWARDS => state.forward_speed.abs() / BACKWARDS_FACTOR,
        MOTION_TURN_RIGHT | MOTION_TURN_LEFT => state.turn_speed.abs(),
        _ => 1.0,
    };
    if speed.is_finite() && speed > 0.0 { speed } else { 1.0 }
}

/// MoveTo refactor phase B/C (2026-10-10) — the per-object spine's inputs to
/// one remote step: each mover's root motion this instant and the moves the
/// transition resolved (`spatial::remote_transition`).
#[derive(Clone, Copy)]
struct SpineStep<'a> {
    roots: &'a HashMap<Guid, RootMotion>,
    resolved: &'a HashMap<Guid, ResolvedRemoteMove>,
}

fn end_remote_arc(body: &mut SpatialBody, guid: Guid, changes: &mut Vec<(Guid, bool)>) {
    if body.remote_arc.take().is_some() {
        changes.push((guid, false));
    }
}

fn dot3(a: Vector3, b: Vector3) -> f32 {
    a.x * b.x + a.y * b.y + a.z * b.z
}

/// D7 (wave 3, critic issue 1): the highest surface a remote body can stand
/// on under `pose` at or below `ceiling_z`, with its normal. Not retail's
/// transition sweep (remotes run none here) but the floors the scene holds:
/// - indoors: the env cell's physics triangles;
/// - outdoors: the terrain collision surface (always solid, whatever the
///   ceiling — an uphill hop meets it) and the landblock's building
///   physics triangles (roofs, ledges, porches) at or below `ceiling_z`.
///
/// Static objects (docks, wagons) carry physics BSPs that are not sampled
/// here. `None` when nothing is resident under the pose.
fn remote_ground_at(scene: &SpatialScene, pose: &WorldPosition, ceiling_z: f32) -> Option<(f32, Vector3)> {
    let up = Vector3::new(0.0, 0.0, 1.0);
    let g = pose.global_coords();
    if pose.is_indoors() {
        let cell = scene.current_cell(pose);
        let room = super::highest_floor_z_under(scene.cell_triangles(cell), g.x, g.y, ceiling_z)
            .map(|z| (z, up));
        // Indoor statics (furniture, platforms) registered on the cell.
        let statics = highest_static_floor(scene.cell_static_physics_bsp(cell), g.x, g.y, ceiling_z);
        return higher_floor(room, statics);
    }
    // Outdoor statics and building BSPs (docks, bridges, wagons, roofs) —
    // the physics BSPs `insert_static_physics_bsp` / `insert_building_physics_bsp`
    // keep resident per landblock (wave 4: the critic's dock regression).
    let statics = scene
        .statics_physics_bsp
        .get(&continent_landblock_key(pose.landblock_id.0))
        .and_then(|list| highest_static_floor(list, g.x, g.y, ceiling_z));
    let terrain = super::faithful_bridge::faithful_terrain_floor(scene, pose);
    let building = super::highest_floor_z_under(
        scene.building_triangles_for_landblock(pose.landblock_id.0 & 0xFFFF_0000),
        g.x,
        g.y,
        ceiling_z,
    );
    // Terrain plane normals are taken facing up (the bounce and the
    // friction projection need the outward normal).
    let terrain = terrain.map(|(z, n)| if n.z < 0.0 { (z, Vector3::new(-n.x, -n.y, -n.z)) } else { (z, n) });
    higher_floor(higher_floor(terrain, building.map(|z| (z, up))), statics)
}

fn higher_floor(a: Option<(f32, Vector3)>, b: Option<(f32, Vector3)>) -> Option<(f32, Vector3)> {
    match (a, b) {
        (Some(x), Some(y)) => Some(if y.0 > x.0 { y } else { x }),
        (x, None) => x,
        (None, y) => y,
    }
}

/// D7 wave 4: the highest WALKABLE polygon (world normal.z >= FLOOR_Z, the
/// same `set_on_walkable` test, acclient.c:322601-322603) of a set of object
/// physics BSPs under world (x, y), at or below `ceiling_z`, with its world
/// normal. Polygons are object-local; a vertex lifts to world as
/// `origin + orientation · (v · scale)` (the inverse of
/// `sweep_sphere_against_object_bsp`'s frame change). The BSP root sphere
/// rejects objects whose footprint cannot cover (x, y).
fn highest_floor_in_bsps<'a, I>(
    bsps: I,
    x: f32,
    y: f32,
    ceiling_z: f32,
) -> Option<(f32, Vector3)>
where
    I: Iterator<Item = &'a Arc<CellPhysicsBsp>>,
{
    use holtburger_dat::physics::BspNode;
    let mut best: Option<(f32, Vector3)> = None;
    for bsp in bsps {
        let scale = if bsp.scale > 0.0 { bsp.scale } else { 1.0 };
        let root = match &bsp.tree {
            BspNode::Internal(n) => n.sphere,
            BspNode::Leaf(l) => l.sphere,
            BspNode::Port(_) => None,
        };
        if let Some(sphere) = root {
            let c = bsp.orientation.rotate_vector(sphere.center * scale) + bsp.origin;
            let r = sphere.radius * scale;
            if (c.x - x) * (c.x - x) + (c.y - y) * (c.y - y) > r * r {
                continue;
            }
        }
        for poly in bsp.polys.values() {
            if poly.vertices.len() < 3 {
                continue;
            }
            let n = bsp.orientation.rotate_vector(poly.plane.normal);
            if n.z < super::FLOOR_Z {
                continue;
            }
            let w: Vec<Vector3> = poly
                .vertices
                .iter()
                .map(|&v| bsp.orientation.rotate_vector(v * scale) + bsp.origin)
                .collect();
            for i in 1..w.len() - 1 {
                let tri = Triangle::new(w[0], w[i], w[i + 1]);
                if !tri.contains_xy(x, y) {
                    continue;
                }
                if let Some(z) = tri.z_at_xy(x, y) {
                    if z <= ceiling_z + 1e-3 && best.is_none_or(|(b, _)| z > b) {
                        best = Some((z, n));
                    }
                }
            }
        }
    }
    best
}

fn highest_static_floor(
    bsps: &[Arc<CellPhysicsBsp>],
    x: f32,
    y: f32,
    ceiling_z: f32,
) -> Option<(f32, Vector3)> {
    highest_floor_in_bsps(bsps.iter(), x, y, ceiling_z)
}

/// D7: one `CPhysicsObj::UpdatePhysicsInternal` slice (acclient.c:317701-
/// 317776) for a remote body. `ground` is the contact-plane normal when the
/// body is in contact on walkable ground (no gravity, `calc_acceleration`
/// :317787; friction, `calc_friction` :316091) and `None` when airborne
/// (gravity, no friction). Returns (offset, next velocity). Exact port of
/// the order: no offset at all for a zero velocity (:317720-317730); clamp;
/// friction; zero below 0.25 m/s; offset = v·q + ½·a·q²; v += a·q.
fn retail_physics_slice(velocity: Vector3, ground: Option<Vector3>, quantum: f32) -> (Vector3, Vector3) {
    let a = if ground.is_some() {
        Vector3::zero()
    } else {
        Vector3::new(0.0, 0.0, REMOTE_ARC_GRAVITY)
    };
    let mut v = velocity;
    let mut offset = Vector3::zero();
    let mut mag2 = dot3(v, v);
    if mag2 > 0.0 {
        if mag2 > REMOTE_ARC_MAX_VELOCITY * REMOTE_ARC_MAX_VELOCITY {
            let k = REMOTE_ARC_MAX_VELOCITY / mag2.sqrt();
            v = Vector3::new(v.x * k, v.y * k, v.z * k);
            mag2 = REMOTE_ARC_MAX_VELOCITY * REMOTE_ARC_MAX_VELOCITY;
        }
        if let Some(n) = ground {
            let vn = dot3(v, n);
            if vn < REMOTE_FRICTION_NORMAL_CUTOFF {
                let k = (1.0 - REMOTE_FRICTION).powf(quantum);
                v = Vector3::new(
                    (v.x - vn * n.x) * k,
                    (v.y - vn * n.y) * k,
                    (v.z - vn * n.z) * k,
                );
            }
        }
        if mag2 - REMOTE_MIN_VELOCITY * REMOTE_MIN_VELOCITY < 0.000_2 {
            v = Vector3::zero();
        }
        offset = Vector3::new(
            v.x * quantum + 0.5 * a.x * quantum * quantum,
            v.y * quantum + 0.5 * a.y * quantum * quantum,
            v.z * quantum + 0.5 * a.z * quantum * quantum,
        );
    }
    v = Vector3::new(v.x + a.x * quantum, v.y + a.y * quantum, v.z + a.z * quantum);
    (offset, v)
}

/// D7: the landing bounce (`handle_all_collisions` acclient.c:321865-321886):
/// a velocity into the surface has its normal component reflected with
/// `elasticity`; the tangential part is kept (and then slides out under
/// friction).
fn remote_landing_bounce(v: Vector3, n: Vector3) -> Vector3 {
    let d = dot3(v, n);
    if d >= 0.0 {
        return v;
    }
    let k = -(d * (REMOTE_ELASTICITY + 1.0));
    Vector3::new(v.x + k * n.x, v.y + k * n.y, v.z + k * n.z)
}

/// D7: one airborne slice of a remote arc. Lands — on the terrain, a building
/// floor it came down onto, or the env-cell floor — as soon as the body is
/// at or below that surface, whichever way it is moving (an uphill hop meets
/// rising terrain while still climbing). Floors above the pre-slice height
/// (a deck the body passes under) do not catch it. With nothing resident
/// it lands back at the take-off height. Returns (next pose, next velocity,
/// landing normal if it landed).
fn step_remote_arc(
    scene: &SpatialScene,
    arc: &super::RemoteArc,
    pose: WorldPosition,
    velocity: Vector3,
    quantum: f32,
) -> (WorldPosition, Vector3, Option<Vector3>) {
    let (offset, v) = retail_physics_slice(velocity, None, quantum);
    let mut next = pose;
    next.coords = next.coords + offset;
    let mut next = if next.is_indoors() {
        next
    } else {
        next.rebucket_outdoor_landblock().normalize_outdoor_cell()
    };
    let (mut floor, normal) = remote_ground_at(scene, &next, pose.coords.z + 0.05)
        .unwrap_or((arc.takeoff_z, Vector3::new(0.0, 0.0, 1.0)));
    // Took off from something we cannot sample: land no lower than the
    // take-off height (fallback only — set at launch when the take-off was
    // more than REMOTE_UNKNOWN_FLOOR_M above every sampled floor).
    if let Some(unsampled) = arc.unsampled_floor {
        floor = floor.max(unsampled);
    }
    if next.coords.z <= floor {
        next.coords.z = floor;
        return (next, v, Some(normal));
    }
    (next, v, None)
}

/// A2-P2 (2026-06-12, W3+ S8) — wire context for a REMOTE position
/// correction, threaded from `apply_entity_position_pack` (and friends)
/// into the scene reconcile so the retail `MoveOrTeleport` lattice
/// (acclient.c:323451-323498) can run. Only constructed on the remote
/// movement-ingest paths; every other reconcile passes `None` and keeps
/// the legacy snap.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RemoteCorrectionCtx {
    /// Wire `pp.has_contact` (acclient.c:145287; ours
    /// `UpdatePositionFlag::IS_GROUNDED`). `None` = the frame carries no
    /// contact bit (AutonomousPosition / PublicUpdatePosition) — treated
    /// as on-contact (S8 OPEN Q2/Q6 ruling: retail's 0xF753-adjacent
    /// `HandleReceivedPosition(..., 1, ...)` call site passes
    /// constant-contact).
    pub contact: Option<bool>,
    /// The local player's runtime pose at ingest — the at-ingest analog
    /// of retail's per-frame cached `player_distance`
    /// (acclient.c:323107-323114; S8 OPEN Q3). `None` (no local player
    /// yet) is treated as ≥ 96 m, i.e. snap.
    pub player_pose: Option<WorldPosition>,
}

/// Constraint-pull the integrator working pose `current` toward the
/// server-forced `target`, returning the corrected pose. Indoor/outdoor
/// awareness comes from `target` (the cell the server is forcing us
/// into):
/// - distance `<= deadband` → leave `current` untouched (already there).
/// - distance `> blip` → leave `current` untouched: too large to be a
///   small rubberband, so this is a routine far-LB broadcast (academy
///   fix) — teleport-class corrections take the `Reset`/`Suspended` hard
///   path, not this one.
/// - otherwise → move toward `target` by at most one constraint-leash;
///   a sub-leash gap collapses onto `target` this tick. Only the origin
///   is pulled — the integrator owns heading, and the forced rotation is
///   still recorded as the authoritative pose by the caller.
fn constrain_local_pose_toward(current: WorldPosition, target: WorldPosition) -> WorldPosition {
    let indoor = target.is_indoors();
    let blip = if indoor {
        BLIP_SNAP_DISTANCE_INDOOR_M
    } else {
        BLIP_SNAP_DISTANCE_OUTDOOR_M
    };
    let leash = if indoor {
        CONSTRAINT_LEASH_INDOOR_M
    } else {
        CONSTRAINT_LEASH_OUTDOOR_M
    };

    let distance = current.distance_to(&target);
    if distance <= RECONCILE_DEADBAND_M || distance > blip {
        // Within the InterpolationManager dead-band (no meaningful
        // drift) or beyond the autonomy-blip radius (not a small
        // rubberband — preserve the working pose): keep `current`.
        return current;
    }

    // Sub-blip, above the dead-band: pull toward the target along the
    // global-space offset, capped at one constraint-leash. When the gap
    // is already within the leash we land exactly on the target this
    // tick (matching ConstrainTo collapsing a small offset).
    let from = current.global_coords();
    let to = target.global_coords();
    let offset = to - from;
    let length = offset.length();
    if length <= leash || length <= EPSILON {
        // Adopt the target origin (+ rotation) wholesale — the leash
        // doesn't bind, so we converge this tick.
        return target;
    }

    let step = offset * (leash / length);
    let stepped_global = from + step;
    // Re-express the stepped global position in `target`'s landblock so
    // the pull doesn't change which landblock the working pose reports
    // mid-correction; the server already told us the destination block.
    let (target_lb_x, target_lb_y) = target.landblock_coords();
    let local = Vector3::new(
        stepped_global.x - (target_lb_x as f32 * METERS_PER_LANDBLOCK),
        stepped_global.y - (target_lb_y as f32 * METERS_PER_LANDBLOCK),
        stepped_global.z,
    );
    WorldPosition {
        landblock_id: target.landblock_id,
        coords: local,
        // Keep the integrator's working heading; the forced rotation is
        // captured in `authoritative_pose` by the caller. (Retail's
        // InterpolateTo keeps heading when the cmdinterp asks it to.)
        rotation: current.rotation,
    }
}

const EPSILON: f32 = 1e-4;

/// B11 exit BFS bound (2026-06-09): the most indoor cells
/// `exited_envcell_to_outdoor` will walk before giving up and staying
/// indoors. Sized well above any housing structure (the largest
/// mansions are ~15 cells) so the cap only ever trips on a malformed or
/// dungeon-scale graph, where "stay indoors, let the server correct" is
/// the safe verdict.
///
/// PORTAL-GRAPH-SPLIT (2026-08-11, batch-D C2): that sizing is an
/// ADJACENCY statement — "how many rooms can a building have" — and the
/// BFS it bounded was walking the UNION graph, where every cell also
/// carries its whole DAT-baked `visible_cells[]` PVS. One dungeon cell's
/// PVS is routinely 17+ entries (the 2026-05-25 fix's own measurement on
/// 0xA9B40100), so the transitive union closure blows past 64 in three
/// hops of any real dungeon, and the overflow arm returns `None` = STAY
/// INDOORS. That is the silent-latch half of the B11 bug the cap was
/// added to protect against, reintroduced by the graph it was reading.
/// With the BFS on [`SpatialScene::cell_adjacency`] the cap is once
/// again sized for what it bounds; overflows are counted in
/// [`SpatialScene::exit_bfs_overflow_count`] so a re-appearance is
/// measurable rather than invisible.
const EXIT_INDOOR_BFS_MAX_CELLS: usize = 64;

#[derive(Debug, Clone)]
pub(crate) struct BodySamplingStore {
    bodies: HashMap<SpatialBodyId, SpatialBody>,
    config: SpatialSamplingConfig,
    next_ephemeral_body_id: u64,
}

impl Default for BodySamplingStore {
    fn default() -> Self {
        Self {
            bodies: HashMap::new(),
            config: SpatialSamplingConfig::default(),
            next_ephemeral_body_id: 1,
        }
    }
}

impl BodySamplingStore {
    fn config(&self) -> SpatialSamplingConfig {
        self.config
    }

    fn set_config(&mut self, config: SpatialSamplingConfig) {
        self.config = config;
    }

    fn runtime_body_view(&self, body_id: SpatialBodyId) -> Option<RuntimeSpatialBodyView> {
        self.body(body_id).map(SpatialBody::runtime_view)
    }

    fn iter_runtime_body_views(&self) -> impl Iterator<Item = RuntimeSpatialBodyView> + '_ {
        self.bodies.values().map(SpatialBody::runtime_view)
    }

    fn body(&self, body_id: SpatialBodyId) -> Option<&SpatialBody> {
        self.bodies.get(&body_id)
    }

    fn body_for_guid(&self, guid: Guid) -> Option<&SpatialBody> {
        self.body(SpatialBodyId::LocalPlayer(guid))
            .or_else(|| self.body(SpatialBodyId::Entity(guid)))
    }

    fn body_mut(&mut self, body_id: SpatialBodyId) -> Option<&mut SpatialBody> {
        self.bodies.get_mut(&body_id)
    }

    fn register_body(&mut self, body: SpatialBody) -> Option<SpatialBody> {
        self.bodies.insert(body.id, body)
    }

    fn update_body(&mut self, body: SpatialBody) -> Option<SpatialBody> {
        let existing = self.bodies.get_mut(&body.id)?;
        Some(std::mem::replace(existing, body))
    }

    fn remove_body(&mut self, body_id: SpatialBodyId) -> Option<SpatialBody> {
        self.bodies.remove(&body_id)
    }

    fn allocate_ephemeral_body_id(&mut self) -> SpatialBodyId {
        let body_id = SpatialBodyId::Ephemeral(self.next_ephemeral_body_id);
        self.next_ephemeral_body_id += 1;
        body_id
    }

    fn register_ephemeral_body(&mut self, pose: WorldPosition, now: Instant) -> SpatialBodyId {
        let body_id = self.allocate_ephemeral_body_id();
        self.register_body(SpatialBody::new_ephemeral(body_id, pose, now));
        body_id
    }
}

/// BSP collision narrow-phase data (PASS 1, 2026-06-02) for one
/// EnvCell, kept in CELL-LOCAL space alongside the cell's `position`
/// frame. This is the parallel to [`SpatialScene::cell_physics_index`]'s
/// flat triangle bag — same source `CellStruct`, but it preserves the
/// ALREADY-PARSED physics BSP tree + the resolved physics polygons
/// instead of fan-triangulating and discarding the tree.
///
/// The query sphere is transformed INTO this cell-local frame at query
/// time (`world → orientation^-1 · (world − origin)`), matching ACE's
/// `SpherePath.LocalSpacePos` — we never transform the tree into world
/// space. Lifetime tracks `cell_physics_index` (cleared on landblock
/// unload).
#[derive(Clone)]
pub struct CellPhysicsBsp {
    /// The parsed physics BSP tree (cell-local planes + bounding
    /// spheres), straight from `CellStruct.physics_bsp`.
    pub tree: holtburger_dat::physics::BspNode,
    /// Physics polygons resolved to cell-local vertices + computed
    /// planes, keyed by the `u16` poly-id the BSP leaves reference.
    pub polys: HashMap<u16, holtburger_dat::physics::ResolvedPolygon>,
    /// Cell origin in WORLD space (landblock origin + EnvCell
    /// `position.origin`).
    pub origin: Vector3,
    /// Cell orientation (EnvCell `position.orientation`). Unit
    /// quaternion; its conjugate maps world→cell-local.
    pub orientation: holtburger_common::Quaternion,
    /// Phase E3.4 — the object's uniform scale (retail `gfxobj_scale.z`;
    /// `CPhysicsPart::find_obj_collisions` caches the swept sphere into the
    /// PART's frame using the PART's scale, acclient.c:314669, NOT the mover's).
    /// Env-cell room geometry and unscaled statics are `1.0`; the bake populates
    /// it from the static/scenery placement scale when non-unit (outdoor scenery).
    pub scale: f32,
}

impl CellPhysicsBsp {
    /// Transform a WORLD-space point into this cell's local frame:
    /// `local = orientation^-1 · (world − origin)`. The orientation is
    /// a unit quaternion so the inverse is its conjugate
    /// `(w, −x, −y, −z)`.
    pub fn world_to_local(&self, world: Vector3) -> Vector3 {
        let q = self.orientation;
        let inv = holtburger_common::Quaternion {
            w: q.w,
            x: -q.x,
            y: -q.y,
            z: -q.z,
        };
        inv.rotate_vector(world - self.origin)
    }

    /// Phase D / WS7 (Option C): the WORLD-space AABB bounding this static's
    /// resolved physics polygons. Each polygon vertex is cell-local, so it is
    /// lifted to world by `origin + orientation · v` (the same frame
    /// [`Self::world_to_local`] inverts). Returns [`Aabb::empty`] when the static
    /// carries no polygons (a tree-only BSP) — the caller skips empty AABBs.
    ///
    /// Used by the per-cell overlap bake
    /// ([`SpatialScene::bake_outdoor_static_overlap_for_landblock`]) to decide
    /// which land cells a building/static footprint overruns, so it can be
    /// registered into every overlapped cell (not just its home cell). The
    /// 8-corner conservative expansion `Aabb::transform_by` does for a part-local
    /// box is unnecessary here: we bound the ACTUAL world vertices directly.
    pub fn world_aabb(&self) -> Aabb {
        let mut aabb = Aabb::empty();
        for poly in self.polys.values() {
            for &v in &poly.vertices {
                aabb.expand_to_include_point(self.orientation.rotate_vector(v) + self.origin);
            }
        }
        aabb
    }
}

/// CAM-STAB (2026-08-04): swept-sphere test against ONE object BSP's resolved
/// physics polygons, run entirely in the object's own frame.
///
/// The polygons of a [`CellPhysicsBsp`] are object-local, so rather than lifting
/// every vertex to world (what [`CellPhysicsBsp::world_aabb`] does, fine for a
/// one-off bake, wasteful per frame) the SEGMENT is brought into the object
/// frame: `world_to_local` then `* 1/scale`, with the sphere radius divided by
/// the same scale — exactly retail `SPHEREPATH::cache_localspace_sphere`
/// (`crates/holtburger-dat/src/transition/spherepath_methods.rs:465-474`,
/// `scalea = 1.0 / scale`) and the convention
/// `faithful_bridge::SceneObjCell::find_obj_collisions` already uses for the
/// static pass (the PART's scale, acclient.c:314669 — not the mover's).
///
/// `scratch` is a caller-owned triangle buffer so a whole stab list costs one
/// allocation instead of one per object. The parametric `t` is scale/frame
/// invariant; the contact point and normal are lifted back to world.
fn sweep_sphere_against_object_bsp(
    bsp: &CellPhysicsBsp,
    start: Vector3,
    end: Vector3,
    radius: f32,
    scratch: &mut Vec<Triangle>,
) -> Option<crate::spatial::GenericSweptHit> {
    let scale = if bsp.scale > 1e-6 { bsp.scale } else { 1.0 };
    let inv = 1.0 / scale;
    scratch.clear();
    for poly in bsp.polys.values() {
        let v = &poly.vertices;
        if v.len() < 3 {
            continue;
        }
        // Fan-triangulate, the same winding `ResolvedPolygon::make_plane`
        // (`holtburger-dat/src/physics.rs:661`) sums its area-weighted normal over.
        for i in 1..v.len() - 1 {
            scratch.push(Triangle::new(v[0], v[i], v[i + 1]));
        }
    }
    if scratch.is_empty() {
        return None;
    }
    let hit = crate::spatial::sweep_sphere_against_triangles(
        scratch.as_slice(),
        bsp.world_to_local(start) * inv,
        bsp.world_to_local(end) * inv,
        radius * inv,
    )?;
    Some(crate::spatial::GenericSweptHit {
        t: hit.t,
        point: bsp.orientation.rotate_vector(hit.point * scale) + bsp.origin,
        normal: bsp.orientation.rotate_vector(hit.normal),
    })
}

/// Cell MEMBERSHIP tree (`CellStruct.cell_bsp`) + cell frame. Answers
/// "is this world point / capsule inside this EnvCell?" purely from
/// geometry — the client-local analogue of ACE `check_building_transit`
/// / `point_in_cell`. Distinct from [`CellPhysicsBsp`] (collision): the
/// cell tree is plane-only (no polygons), so this carries just the tree
/// + the cell frame for the world→local query transform. Lifetime
/// tracks `cell_aabbs` (cleared on landblock unload).
#[derive(Clone)]
pub struct CellMembership {
    /// The parsed cell-membership BSP tree (cell-local splitting
    /// planes), straight from `CellStruct.cell_bsp`.
    pub tree: holtburger_dat::physics::BspNode,
    /// Cell origin in WORLD space (landblock origin + EnvCell
    /// `position.origin`).
    pub origin: Vector3,
    /// Cell orientation (EnvCell `position.orientation`); unit
    /// quaternion, conjugate maps world→cell-local.
    pub orientation: holtburger_common::Quaternion,
}

impl CellMembership {
    /// `local = orientation^-1 · (world − origin)` — identical to
    /// [`CellPhysicsBsp::world_to_local`].
    pub fn world_to_local(&self, world: Vector3) -> Vector3 {
        let q = self.orientation;
        let inv = holtburger_common::Quaternion {
            w: q.w,
            x: -q.x,
            y: -q.y,
            z: -q.z,
        };
        inv.rotate_vector(world - self.origin)
    }
}

// PERF Fix 2 (2026-07-23): identity + generation stamp for the faithful
// bridge's PERSISTENT (thread-local) built-cell handle cache. The cache is
// valid only for (this exact scene instance, this exact revision of its
// collision-geometry tables):
//   * `scene_id` is unique per instance PER THREAD (the cache is
//     thread-local, so per-thread uniqueness suffices). `Clone` deliberately
//     assigns a FRESH id — a clone is a different instance that can diverge,
//     and a fresh id can never falsely hit cache entries built from another
//     instance (the per-tick `collision_scene` JS-shadow clone is never used
//     for transitions, so its fresh id costs nothing).
//   * `rev` bumps on EVERY mutation of a table the faithful bridge's
//     `build_cell` / `get_landcell` path reads (cell physics/static BSPs,
//     membership, portal graph, cell AABBs, terrain heights/water codes,
//     outdoor statics) — see `bump_collision_rev` callers. Over-bumping is
//     safe (a spurious cache clear); under-bumping is NOT (stale collision
//     geometry), so mutators of non-consumed tables may still bump.
thread_local! {
    static NEXT_SCENE_COLLISION_ID: std::cell::Cell<u64> = const { std::cell::Cell::new(1) };
}

#[derive(Debug)]
struct CollisionRevStamp {
    scene_id: u64,
    rev: u64,
}

impl CollisionRevStamp {
    fn fresh() -> Self {
        let scene_id = NEXT_SCENE_COLLISION_ID.with(|c| {
            let v = c.get();
            c.set(v + 1);
            v
        });
        Self { scene_id, rev: 0 }
    }
}

impl Clone for CollisionRevStamp {
    /// A clone is a DIFFERENT scene instance — fresh id, so cached handles
    /// keyed to the source instance can never be served for the clone (and
    /// vice versa) even though their content is identical at clone time.
    fn clone(&self) -> Self {
        Self::fresh()
    }
}

/// CLI-SEND (2026-10-08): `Sync` cumulative diagnostics counter for the
/// `&self`-bumped `SpatialScene` probes (`scenery_narrow_hits`,
/// `exit_bfs_overflows`, the `*_arm_evals` reachability probes, the
/// combat-radii counters). These were `Cell<u64>` since 3d466147, which made
/// `SpatialScene` — and with it `WorldState` — `!Sync`, so
/// `apps/holtburger-cli`'s `tokio::spawn(async move { client.run().await })`
/// failed with E0277. Same `get` / `set` surface as the `Cell` it replaces;
/// `Relaxed` ordering (pure monotone diagnostics, never used to synchronise
/// anything). `Clone` copies the current value, exactly as the `Cell<u64>`
/// copy did for the per-tick `collision_scene` mirror clone. `AtomicU64` is
/// available on wasm32 (lowered to plain loads/stores without the atomics
/// target feature), so the wasm build is unaffected.
#[derive(Debug, Default)]
struct DiagCounter(std::sync::atomic::AtomicU64);

impl DiagCounter {
    const fn new(v: u64) -> Self {
        Self(std::sync::atomic::AtomicU64::new(v))
    }

    #[inline]
    fn get(&self) -> u64 {
        self.0.load(std::sync::atomic::Ordering::Relaxed)
    }

    #[inline]
    fn set(&self, v: u64) {
        self.0.store(v, std::sync::atomic::Ordering::Relaxed);
    }
}

impl Clone for DiagCounter {
    fn clone(&self) -> Self {
        Self::new(self.get())
    }
}

// F4-5 (grind-loop G-2, 2026-06-11): the wasm recv-loop snapshots this
// struct into the JS-readable camera-sweep shadow (since 2026-10-07 via
// `collision_view`, at most every 100 ms). The immutable geometry tables
// (triangle bags, BSPs, AABB/portal indexes) dominate that copy, so they're
// `Arc`-wrapped: the snapshot is a refcount bump, and the rare load/unload
// mutations go through `Arc::make_mut` (which deep-clones the one mutated
// table only while a snapshot still shares it). Per-tick mutable state
// (entity_poses, body_store, landblock_map, door exclusions) stays plain;
// `collision_view` leaves it out of the snapshot.
#[derive(Clone)]
pub struct SpatialScene {
    landblock_map: HashMap<Guid, HashSet<Guid>>,
    entity_poses: HashMap<Guid, WorldPosition>,
    body_store: BodySamplingStore,
    physics: Arc<dyn SpatialPhysics>,
    /// Phase 6 step B: per-cell building AABB index. Keyed by full
    /// 32-bit cell id (`landblock_id | cell_low_word`). Populated
    /// from a landblock-load path which walks each `BuildInfo`
    /// placement's Setup, derives per-part AABBs from GfxObj
    /// vertex data, transforms them by the placement's frame, and
    /// buckets each AABB into the cell its centre falls into.
    /// The integrator's swept-sphere clamp queries this map by the
    /// player's current cell + the cells the swept volume crosses.
    building_aabb_index: Arc<HashMap<u32, Vec<BuildingAabbEntry>>>,
    /// Phase 6 step D: portal-driven visibility graph. Keyed by full
    /// 32-bit cell id; each entry lists every cell reachable through
    /// a single CellPortal record on the source EnvCell. Populated by
    /// `fetchEnvCellsInLandblock` (see the wasm bundle's pending pile)
    /// and consulted per-frame to compute the active render set.
    /// Stairs are EnvCell-to-EnvCell portal connections — there is no
    /// special-cased stair logic; walking up shifts `current_cell`,
    /// which shifts the BFS frontier, which swaps the visible set.
    ///
    /// PORTAL-GRAPH-SPLIT (2026-08-11, batch-D C2): this is the UNION
    /// graph — real `CellPortal` edges PLUS the DAT-baked
    /// `visible_cells[]` PVS closure (both pushed by
    /// `fetchEnvCellsInLandblock` since the 2026-05-25 visibility fix).
    /// It is the RENDER graph and only the render graph. Anything that
    /// asks "can the player/camera GO there" reads [`Self::cell_adjacency`].
    cell_portal_graph: Arc<HashMap<u32, Vec<u32>>>,
    /// PORTAL-GRAPH-SPLIT (2026-08-11, batch-D C2): the WALKABLE cell
    /// graph. One edge per real `CellPortal` record on the source
    /// EnvCell — retail's `CEnvCell::portals` / `CCellPortal::
    /// GetOtherCell` list (acclient.c:362341) — and nothing else.
    ///
    /// Why it exists: `cell_portal_graph` merges those edges with
    /// `visible_cells[]`, which is a PVS (potentially-visible set), i.e.
    /// the transitive closure Turbine's level-build tools baked so a
    /// depth-1 BFS reaches everything the camera might see. A PVS edge
    /// means "that cell is visible from here", NOT "there is a doorway
    /// from here to there" — a dungeon cell's 17-entry VisibleCells
    /// routinely lists rooms three walls away. Every physics/camera
    /// consumer that walked the union was therefore free to re-seat the
    /// player's cur_cell, relax the containment net, or refuse an
    /// outdoor exit THROUGH A WALL. Those consumers
    /// (`current_cell`, `clip_segment_to_cell_space`,
    /// `exited_envcell_to_outdoor`, `at_interior_doorway`,
    /// `cell_has_outdoor_exit`, and the faithful bridge's
    /// `build_cell_inner` neighbour resolve) read this map;
    /// `render_set` / `compute_visibility_*` keep the union.
    ///
    /// Same lifetime, same keying, same directedness as
    /// `cell_portal_graph`; populated by [`Self::insert_cell_portal`]
    /// (the PVS-only feed goes through
    /// [`Self::insert_cell_visible_edge`], which does NOT touch this
    /// map) and pruned by the same landblock-unload retains.
    cell_adjacency: Arc<HashMap<u32, Vec<u32>>>,
    /// Phase 6 step D: world-space AABB for each cell, keyed by full
    /// 32-bit cell id. Used by `current_cell` to pick the indoor cell
    /// containing a position when several Z-stacked cells share the
    /// same XY footprint. Outdoor cells aren't stored here — their
    /// containment is computed from the 8x8 grid in O(1) by
    /// `WorldPosition::derived_outdoor_cell_id`.
    cell_aabbs: Arc<HashMap<u32, Aabb>>,
    /// 2026-06-04 (Phase 4 ambient-sound gate): per-cell SeenOutside
    /// bit, keyed by full 32-bit cell id. `true` when the EnvCell's
    /// `flags & ENVCELL_FLAG_SEEN_OUTSIDE (0x01)` is set (env_cell.rs:32).
    /// Retail feeds outdoor ambient into an EnvCell when the cell is an
    /// outdoor cell OR this bit is set — acclient.c:146721/146746. Lives
    /// parallel to `cell_aabbs` (populated by `fetchEnvCellsInLandblock`
    /// via the same pending-pile drain, cleared on landblock unload). The
    /// liveness.rs:137-143 TODO documents this exact lookup.
    cell_seen_outside: Arc<HashMap<u32, bool>>,
    /// 2026-05-10 indoor collision (Phase 6 step G follow-on):
    /// world-space physics triangles per cell, populated by the
    /// wasm bundle's `populateCellPhysicsForLandblock` from
    /// `Environment.cell_structures[id].physics_polygons` (the parser
    /// preserves these but the renderer ignores them — they're
    /// collision-only). Triangles are pre-transformed through the
    /// EnvCell's `position` frame so the per-tick swept-capsule
    /// kernel doesn't have to redo the cell-frame rotation each
    /// frame. Cleared on landblock unload alongside `cell_aabbs`.
    cell_physics_index: Arc<HashMap<u32, CellPhysicsMesh>>,
    /// BSP collision (PASS 1, 2026-06-02): per-cell physics BSP tree +
    /// resolved physics polygons + cell frame, keyed by full 32-bit
    /// cell id (parallel to `cell_physics_index`). Populated by
    /// `fetchEnvCellsInLandblock`'s collision walk when the
    /// `USE_PHYSICS_BSP` path is built — the data is preserved
    /// regardless of the integrator flag so flipping the flag on is a
    /// pure runtime switch. Read by [`Self::cell_physics_bsp_solid`]
    /// (the low+high two-sphere query) when the flag is on. Cell-local
    /// geometry; the query sphere is transformed into the cell frame
    /// (see [`CellPhysicsBsp::world_to_local`]). Cleared on landblock
    /// unload alongside `cell_physics_index`.
    ///
    /// PERF (2026-07-23): values are `Arc<CellPhysicsBsp>` so consumers that
    /// need an owned `'static` handle (the faithful bridge's [`super::
    /// faithful_bridge::SceneObjCell`]) share the parsed BSP tree with an O(1)
    /// refcount bump instead of deep-cloning it. The per-transition
    /// `build_cell_inner` deep-clone of every visited cell's tree was the
    /// dominant main-thread cost in portal dungeons (~18% hashbrown clone +
    /// ~15% BspNode::clone in the frozen-bot profile).
    cell_physics_bsp: Arc<HashMap<u32, Arc<CellPhysicsBsp>>>,
    /// Phase C (2026-06-28): per-cell PRECISE physics BSPs for an EnvCell's
    /// resident STATIC OBJECTS (the `stab_list` — furniture, doors, props),
    /// keyed by full 32-bit cell id. The indoor twin of `statics_physics_bsp`
    /// (which is outdoor/per-landblock): each [`CellPhysicsBsp`] is one static's
    /// `GfxObj.physics_bsp` + resolved polys, framed to WORLD via the placement
    /// origin/orientation. `cell_physics_bsp` carries only the cell ENVIRONMENT
    /// (walls/floor/ceiling); a cell's statics are NOT baked into it, so the
    /// faithful driver tests them separately via
    /// [`super::faithful_bridge::SceneObjCell::find_obj_collisions`]. Cleared on
    /// landblock unload alongside `cell_physics_bsp`.
    ///
    /// LIVE FEED (TODO, wasm-only): nothing populates this yet — the wasm
    /// bundle's `fetchEnvCellsInLandblock` static-object loop currently builds
    /// render-only `StaticObjectPlacement`s. A populate pass mirroring the
    /// outdoor `populateStaticsAabbsForLandblock` BSP extraction must push each
    /// stab's resolved physics BSP here for the gap to close on the live path.
    ///
    /// PERF (2026-07-23): `Arc` values — see [`Self::cell_physics_bsp`]. Also
    /// makes the WS7 overlap bake's multi-cell registration of one static a
    /// refcount bump per cell instead of a deep copy per cell.
    cell_static_physics_bsp: Arc<HashMap<u32, Vec<Arc<CellPhysicsBsp>>>>,
    /// COL-27 (2026-07-28) — SOURCE list for the INDOOR twin of the WS7
    /// outdoor overlap bake, keyed by landblock high word. Every ENVCELL
    /// static staged through [`Self::insert_cell_static_physics_bsp`] is
    /// recorded here as `(owning_cell_id, bsp)` so
    /// [`Self::bake_envcell_static_overlap_for_landblock`] can rebuild this
    /// landblock's indoor per-cell registrations from scratch (clear +
    /// re-register), keeping the bake idempotent across the incremental
    /// EnvCell drain. `Arc` values ⇒ a recorded source entry is a refcount
    /// bump, not a tree copy. Cleared with the rest of the cell tables in
    /// [`Self::clear_cells_for_landblock`].
    envcell_statics_source: Arc<HashMap<u32, Vec<(u32, Arc<CellPhysicsBsp>)>>>,
    /// Terrain→EnvCell entry (2026-06-02): per-cell MEMBERSHIP bsp
    /// (`CellStruct.cell_bsp`) + cell frame, keyed by full 32-bit cell
    /// id (parallel to `cell_physics_bsp`). Populated by
    /// `fetchEnvCellsInLandblock`'s cell walk regardless of any flag.
    /// Read by [`Self::entered_envcell_for_outdoor_pose`] so the
    /// integrator can flip the player indoors locally the tick the
    /// capsule enters a cell — mirroring retail's client-local
    /// `check_building_transit` — instead of waiting for the server
    /// `UpdatePosition`. Cleared on landblock unload alongside
    /// `cell_aabbs` / `cell_physics_bsp`.
    ///
    /// PERF (2026-07-23): `Arc` values — see [`Self::cell_physics_bsp`] (the
    /// membership tree is a `BspNode` too, cloned per neighbour per transition
    /// on the old path).
    cell_membership: Arc<HashMap<u32, Arc<CellMembership>>>,
    /// Phase 5 PView port (2026-05-25): per-cell portal polygons in
    /// world space, for screen-space portal-frustum clipping. Keyed by
    /// the EnvCell's full 32-bit cell id; each entry is a list of
    /// portals on that cell, each with the connected `other_cell_id`
    /// and the polygon vertices (already transformed through the
    /// EnvCell's `position` frame). Populated alongside
    /// `cell_physics_index` from the Environment record's
    /// `polygons` map (the same drawing polygons the renderer skips
    /// for portal openings — see env_cell.rs:65 `polygon_id`).
    /// Cleared on landblock unload alongside `cell_aabbs`.
    cell_portal_polygons: Arc<HashMap<u32, Vec<CellPortalPolygon>>>,
    /// Phase 6 step E: door GUID → `(building_id, part_index)` lookup.
    /// JS-side door binding is by entity GUID (the ACE-broadcast `Door`
    /// weenie's full guid); the AABB index is keyed by per-part
    /// `(BuildingId, u8)` because the same door part may belong to a
    /// building shared by many cells. JS calls `register_door_part` once
    /// per spawned door (after matching the door's setup_id + part bbox
    /// against the building's AABB entries) so subsequent
    /// `set_door_aabb_active` calls only need the door GUID.
    door_part_index: HashMap<u64, (BuildingId, u8)>,
    /// PR-RR 2026-05-23 (interim): per-open-door world-space AABB.
    /// Populated by the recv loop on `WorldEvent::DoorStateChanged
    /// { state: Open }` from the door entity's pose + capsule extent,
    /// cleared on `state: Closed`. Consumed by
    /// `clamp_delta_against_cell_walls_with_exclusions` to skip cell-
    /// mesh triangles representing the (now-open) door panel —
    /// EnvCell BSP polys are baked once at landblock-load and don't
    /// support per-part toggle today (see docs/FOLLOW_ONS.md "Indoor
    /// door per-poly toggle" for the proper fix). Keyed by door GUID
    /// so the open→closed transition can remove the matching entry
    /// without rebuilding the set.
    open_door_exclusion_aabbs: HashMap<u32, Aabb>,
    /// Phase 6 step E follow-up (2026-05-09): per-placement world-space
    /// origin (xy only — Z varies along the landblock height field and
    /// isn't load-bearing for sprite lookup) keyed by `BuildingId`. The
    /// recv-loop's ObjectCreate door-registration arm uses this to
    /// project a `(BuildingId, part_index)` match back into the JS-side
    /// `buildingMap` keying scheme, which encodes
    /// `${landblockId}_${x.toFixed(2)}_${y.toFixed(2)}_${modelId}`.
    /// Populated alongside the AABB index by
    /// `populateBuildingAabbsForLandblock`; cleared per-landblock by
    /// `clear_building_aabbs_for_landblock`.
    building_origins: Arc<HashMap<BuildingId, (f32, f32)>>,
    /// OpenAC comparison 2026-10-04 (collision F1): retail's building
    /// portal list per OUTDOOR landcell — `CSortCell::building` →
    /// `CBuildingObj::portals[i]->other_cell_id`, the EnvCells an outdoor
    /// mover can transit into (`CLandCell::find_transit_cells`
    /// acclient.c:355423 → `CSortCell::find_transit_cells` :356087 →
    /// `CBuildingObj::find_building_transit_cells` :719068 →
    /// `CEnvCell::check_building_transit` :348110). Keyed by the full
    /// outdoor cell id the building is registered on
    /// (`CLandBlock::init_buildings` :352114 — the landcell containing the
    /// building origin); values are full EnvCell ids. Populated by
    /// [`Self::set_landblock_building_portals`], cleared with the other
    /// building tables in [`Self::clear_building_aabbs_for_landblock`].
    building_transit_cells: Arc<HashMap<u32, Vec<u32>>>,
    /// Landblock high words whose building portal list has been registered
    /// (even an empty one). The faithful bridge only trusts the driver's
    /// outdoor→EnvCell pick once this landblock's buildings are known;
    /// before that it keeps the legacy entry test.
    building_portal_landblocks: Arc<HashSet<u32>>,
    /// landdefs-terrain-2 (housing barriers): each EnvCell's
    /// `restriction_obj`, the house object guid the cell is restricted to
    /// (EnvCell pack-bitfield 0x8, `env_cell.rs`). Keyed landblock high word
    /// → cell id → guid. Same lifetime as `cell_aabbs`: filled by the
    /// `fetchEnvCellsInLandblock` drain, dropped on landblock unload.
    cell_restrictions: Arc<HashMap<u32, HashMap<u32, u32>>>,
    /// landdefs-terrain-2: the outdoor half. `CLandBlockInfo::restriction_table`
    /// (landcell id → house guid), which `CLandBlock::init_static_objs`
    /// stamps onto each landcell through `CLandBlockInfo::GetRestrictionIID`
    /// (acclient.c:352870-352880, :351250). Keyed landblock high word →
    /// landcell id → guid. Shares the LandBlockInfo building lifetime.
    landcell_restrictions: Arc<HashMap<u32, HashMap<u32, u32>>>,
    /// Collision round 3 (F6): building physics BSPs by `Arc` address, see
    /// [`Self::insert_building_physics_bsp`] / [`Self::is_building_bsp`].
    building_bsps: Arc<HashMap<usize, std::sync::Weak<CellPhysicsBsp>>>,
    /// Objects in the transition: each SetupModel's collision primitives
    /// (`CSetup` cylspheres / spheres) by setup id — what
    /// `CPhysicsObj::FindObjCollisions` tests a non-BSP object with
    /// (acclient.c:316229-316276). See `obj_collision.rs`.
    setup_collision_shapes: Arc<HashMap<u32, Arc<super::obj_collision::SetupCollisionShapes>>>,
    /// Workstream C (3D camera collision, 2026-05-11): per-landblock
    /// world-space AABB index for non-building outdoor static placements
    /// (signs, props, trees). Keyed by the landblock high word (the
    /// 0xXXYY0000 form of `BuildingId.landblock_id`) so the camera
    /// sweep can query just the entries near the player's current
    /// landblock without scanning every static loaded across all 9
    /// landblocks in the Holtburg 3x3 ring.
    ///
    /// Populated by the wasm bundle's `populateStaticsAabbsForLandblock`
    /// from `LandblockInfo.objects` (the `Stab` list); cleared per-
    /// landblock when the LB unloads. Indoor statics ride through the
    /// existing `EnvCellPlacement.static_objects` path and don't land
    /// here — they're picked up by the cell-mesh sweep.
    statics_aabb_index: Arc<HashMap<u32, Vec<StaticAabbEntry>>>,
    /// B4 Tier-2 (2026-06-09): per-landblock PRECISE physics BSPs for
    /// outdoor statics, the parallel of `statics_aabb_index`. Keyed by
    /// landblock high word; one [`CellPhysicsBsp`] per physics-bearing
    /// static placement (its `GfxObj.physics_bsp` + resolved polys, framed
    /// to world via the placement origin/orientation). Populated alongside
    /// the AABBs by `populateStaticsAabbsForLandblock`; cleared per
    /// landblock on unload. Consulted only when `USE_STATIC_BSP` is on, via
    /// [`Self::resolve_static_bsp_pushout`] — the AABB stays the default /
    /// gate-off path, so this is a pure additive runtime switch.
    /// PERF (2026-07-23): `Arc` values — see [`Self::cell_physics_bsp`].
    statics_physics_bsp: Arc<HashMap<u32, Vec<Arc<CellPhysicsBsp>>>>,
    /// Dynamic building physics colliders keyed by object GUID (M1: ISO containers).
    dynamic_building_bsps: Arc<HashMap<u32, (u32, Arc<CellPhysicsBsp>, Vec<u32>)>>,
    /// DAT-01 phase 2a (2026-07-27): per-landblock BAKED PROCEDURAL SCENERY
    /// colliders — the trees/rocks/bushes `holtburger-scenery-bake` writes to
    /// `dist/scenery/*.jsonl`, which had NO collision representation at all
    /// (COL-01 / COL-29). Keyed by landblock high word, the same shape as
    /// `statics_aabb_index`; one SoA [`SceneryColliderBatch`] per landblock
    /// rather than a `Vec` of entries because the hot loop is an AABB reject
    /// over one column (design §4).
    ///
    /// Distinct from `statics_aabb_index` on purpose even though retail keeps
    /// both in ONE `CLandBlock::static_objects` array: ours arrive from
    /// different feeds (LandblockInfo stabs vs. the scenery JSONL), carry
    /// different narrow phases (AABB/BSP vs. cylsphere), and land on
    /// different schedules. Merging them would couple the scenery gate to the
    /// shipped statics path.
    ///
    /// Populated by the wasm bundle's `populateSceneryCollidersForLandblock`;
    /// cleared per landblock on unload by
    /// [`Self::clear_scenery_colliders_for_landblock`] and by the batched
    /// [`Self::clear_landblocks_collision`]. Consulted only when
    /// `USE_SCENERY_COLLISION` is on, so the data lands regardless of the
    /// gate — flipping it is a pure runtime switch with no re-bake.
    /// `Arc` values for the same per-tick-snapshot reason as the tables above.
    scenery_colliders: Arc<HashMap<u32, Arc<super::scenery::SceneryColliderBatch>>>,
    /// DAT-01 phase 2e: cumulative count of scenery narrow-phase CONTACTS
    /// (a swept cylsphere hit or a pushout) since the scene was created.
    /// Interior-mutable ([`DiagCounter`], formerly `Cell<u64>`) because the
    /// integrator holds `&SpatialScene` — the same borrow shape
    /// `resolve_static_bsp_pushout` runs under. Diagnostics only; read
    /// through `__diag.collision`. Survives the per-tick `collision_scene`
    /// mirror clone (`DiagCounter::clone` copies the value).
    scenery_narrow_hits: DiagCounter,
    /// PORTAL-GRAPH-SPLIT (2026-08-11, batch-D C2): cumulative count of
    /// [`Self::exited_envcell_to_outdoor`] BFS walks that hit
    /// [`EXIT_INDOOR_BFS_MAX_CELLS`] and bailed with "stay indoors".
    /// That arm is a REFUSAL to re-derive outdoor membership — the exact
    /// shape of the B11 latch — and before this task it fired silently.
    /// It should read 0 for the whole life of any real session; a
    /// non-zero value means some structure's walkable graph exceeded 64
    /// rooms (raise the cap) or an edge feed is putting non-portal edges
    /// back into `cell_adjacency` (fix the feed). Same [`DiagCounter`]
    /// diagnostics shape as `scenery_narrow_hits`.
    exit_bfs_overflows: DiagCounter,
    /// DAT-01 phase 2d/2e — REACHABILITY probe. Bumped once per movement
    /// slice at the scenery arm's site in
    /// `MovementSystem::advance_manual_slice_via_transition`,
    /// **unconditionally — outside the `USE_SCENERY_COLLISION` check**.
    ///
    /// This exists because the arm's first home was dead code: the legacy
    /// statics/building clamp chain in
    /// `advance_local_pose_for_manual_drive_slice` is unreachable under
    /// `USE_UNIFIED_TRANSITION`, so a gated arm placed there would report
    /// "off, no effect" while ON and while OFF, forever, identically. A
    /// counter that only moved when the flag was ON could not have caught
    /// that. Bumping unconditionally means a live client with the flag OFF
    /// still proves the SITE runs — and because the gate is a `const bool`,
    /// a reached site plus a `true` const is a compile-time guarantee that
    /// the body runs.
    ///
    /// Read as `__diag.collision.residency().sceneryArmEvals`. Nonzero after
    /// a few seconds of walking ⇒ the arm is live.
    scenery_arm_evals: DiagCounter,
    /// TIER-3 (2026-07-28, COL-16/COL-17 + stationary `isOnGround`) — the same
    /// unconditional-reachability probe for the WORLD-frame terrain contact-plane
    /// arm in `faithful_bridge::faithful_find_transitional_position`. Bumped
    /// OUTSIDE the `world_frame_terrain_plane` gate so "flag off" and "arm in dead
    /// code" stay distinguishable (system.rs:4783-4886 is dead; a physics arm
    /// added there would pass its smoke test while doing nothing).
    ///
    /// Read as `__diag.collision.residency().terrainPlaneFrameArmEvals`. Nonzero
    /// after any faithful outdoor slice ⇒ the arm is on the live movement path.
    terrain_plane_frame_arm_evals: DiagCounter,
    /// COL-27 (2026-07-28) — the same unconditional-reachability probe for the
    /// INDOOR envcell-static overlap bake. Bumped OUTSIDE the
    /// `overlap_enabled` gate at the top of
    /// [`Self::bake_envcell_static_overlap_for_landblock`] so "flag off" and
    /// "bake never enqueued" stay distinguishable.
    ///
    /// Read as `__diag.collision.residency().envcellStaticOverlapArmEvals`.
    /// Nonzero after entering any dungeon ⇒ the bake is on the live path.
    envcell_static_overlap_arm_evals: DiagCounter,
    /// PERF Fix 2 (2026-07-23): identity + generation for the faithful
    /// bridge's persistent built-cell cache (see [`CollisionRevStamp`]).
    /// Bumped by [`Self::bump_collision_rev`] from every mutator of a
    /// collision-geometry table; read via [`Self::collision_cache_key`].
    collision_stamp: CollisionRevStamp,
    /// Workstream C (3D camera collision, 2026-05-11): per-landblock
    /// world-space physics triangles for building interiors / basements.
    /// **This is the building-side parallel of `cell_physics_index`.**
    ///
    /// In Asheron's Call's data model:
    /// - **Regular building interiors (incl. basements)** live in the
    ///   building's `SetupModel` parts → each part's `GfxObj.physics_-
    ///   polygons` field. They are NOT EnvCells. This index covers them.
    /// - **EnvCells** (dungeons, apartments, instanced indoor spaces)
    ///   have their physics in `Environment.physics_polygons`. Those
    ///   live in `cell_physics_index` keyed by cell id.
    ///
    /// Both feed the same `sweep_sphere_against_triangles` primitive,
    /// but the population paths are distinct and the index keys differ
    /// (landblock_high here, full cell_id for the cell index).
    ///
    /// Populated by `populateBuildingAabbsForLandblock` (extended in
    /// Workstream C to walk each part's GfxObj.physics_polygons in the
    /// same per-part frame transform used for AABBs); cleared per-
    /// landblock alongside the AABB index when the LB unloads.
    building_physics_index: Arc<HashMap<u32, Vec<Triangle>>>,
    /// Phase D / WS1 (2026-06-28): per-landblock terrain vertex heights for the
    /// faithful OUTDOOR CTransition path. Keyed by the landblock HIGH WORD
    /// (`0xXXYY0000` — `cell_id & 0xFFFF_0000`), the same key form
    /// [`WorldState::terrain_heights`] (`crate::state::types`) uses; the value is
    /// the landblock's 9×9 corner-height grid in `vx * 9 + vy` order (identical
    /// layout to `WorldState::terrain_heights` and `terrain_height_at`). This is
    /// the residency signal [`<SpatialScene as
    /// holtburger_dat::transition::objcell::Landscape>::get_landcell`] keys on
    /// (an outdoor land cell exists for the faithful ring only when its landblock
    /// is loaded) and the corner-height source the WS2/WS3 terrain-triangle build
    /// reads. Populated by [`Self::populate_terrain_heights`] (the wasm
    /// landblock-load feed, mirroring the Phase C BSP staging); cleared per
    /// landblock by [`Self::clear_terrain_heights_for_landblock`] on unload.
    terrain_heights: Arc<HashMap<u32, [f32; 81]>>,
    /// Phase 3 Phase E3.6 (2026-06-29): per-landblock terrain TYPE codes for the
    /// faithful OUTDOOR water gate. Same key form (`cell_id & 0xFFFF_0000`) and
    /// `vx * 9 + vy` layout as [`Self::terrain_heights`]; each entry is the
    /// landblock's 9×9 grid of `(CellLandblock.terrain >> 2) & 0x1F` terrain-type
    /// codes — exactly what lib.rs's heightmap parse already computes as
    /// `terrain_codes`. The faithful outdoor cell builder
    /// ([`super::faithful_bridge::build_outdoor_cell`]) reads this to classify a
    /// 24 m cell's water type from its 4 corner codes (retail `CalcCellWater`,
    /// acclient.c:353608 → water iff `TERRAIN_SURF_CHAR[code] == WATER`, i.e.
    /// code ∈ `16..=20`; ACE `SurfChar` agrees). `None` ⇒ NotWater (fail-soft).
    /// Populated by [`Self::populate_terrain_water_codes`], cleared per landblock
    /// by [`Self::clear_terrain_water_codes_for_landblock`].
    terrain_water_codes: Arc<HashMap<u32, [u8; 81]>>,
    /// spawnz (2026-10-18): per landblock (`cell_id & 0xFFFF_0000`), which of
    /// its collision parts have been drained into the scene
    /// (`LANDBLOCK_COLLISION_BUILDINGS` | `LANDBLOCK_COLLISION_STATICS`). A
    /// remote settle ([`Self::start_remote_settles`]) waits for both, so a
    /// creature on a dock, porch or roof is not dropped through a floor that
    /// has not streamed in yet. Set by [`Self::mark_landblock_collision_part`],
    /// cleared by [`Self::clear_landblocks_collision`].
    landblock_collision_parts: HashMap<u32, u8>,
    /// Workstream Sky-B (parametric skybox, 2026-05-11): the parsed
    /// SkyDesc + GameTime for the active Region. `None` until the
    /// wasm bundle's `populateSkyDescFromRegion` lands; populated once
    /// per session on `kind=7 EnteredWorld` from Region `0x13000000`.
    ///
    /// The `(SkyDesc, GameTime)` pair is the *static* portion of the
    /// skybox — DayGroup keyframes, SkyObject DIDs, time anchors. The
    /// *dynamic* portion (current_time_of_day, day_group_index, lerped
    /// lighting) is computed per-frame by `crate::sky::SkyEvalState`
    /// against this data. Renderer reads via
    /// `SessionHandle::getSkyState()` / `getSkyObjectStates()` which
    /// internally call `SkyEvalState::evaluate(&self.sky_desc, ...)`.
    ///
    /// Boxed because the value is large (Dereth's SkyDesc ships 20
    /// DayGroups × {7 SkyObjects + 11 SkyTimeOfDay} ≈ 7-10 KB) and
    /// the rest of `SpatialScene` is per-frame hot — keeping the
    /// SkyDesc heap-side avoids paying the copy cost on every body
    /// snapshot clone in the integrator.
    sky_desc: Option<Box<(SkyDesc, holtburger_dat::file_type::GameTime)>>,
    /// A2-P2 (2026-06-12, W3+ S8) — runtime switch for the REMOTE
    /// `MoveOrTeleport` lattice + per-frame remote manager step. Set
    /// once at world creation by the wasm caller; native has no remote
    /// driver to compose with and leaves the struct default (S8 OPEN
    /// Q9).
    ///
    /// F5 (2026-07-27) — DEFAULT-DOC CORRECTION. This field's default
    /// is `false`, but on the SHIPPED wasm path the caller installs
    /// `true` unless the URL says otherwise: `parse_remote_interp_flag`
    /// / `parse_unified_tick_flag` / `parse_wire_state_packs_flag` are
    /// all coded `!search.contains("<flag>=off")`, so an ABSENT flag
    /// reads ON (F-2026-06-27 default-on flip). The prior wording
    /// ("Default `false` = byte-identical hard-snap reconcile") named
    /// the struct default and read as the SHIPPED default, which it has
    /// not been since 2026-06-27. Trust the readers, not this comment
    /// and not url-flags.md.
    remote_interp_enabled: bool,
    /// A2-P2: per-tick ledger of remote bodies the manager stepped this
    /// frame (guid → stepped pose), drained by the wasm TickMovement arm
    /// into the JS-readable remote-pose export. Sparse by design: idle
    /// bodies never appear (the JS legacy dead-reckon path keeps owning
    /// them between corrections — S8 §5 risk 2).
    remote_stepped_poses: HashMap<Guid, WorldPosition>,
    /// OpenAC comparison 2026-10-04 (remote motion D1): advance idle OUTDOOR
    /// remote bodies by their interpreted-state velocity every slice (see
    /// [`Self::step_remote_position_managers`]). `?remoteRootMotion=off`.
    remote_root_motion_enabled: bool,
    /// motion-remote-1 (2026-10-13): the spine's root motion travels at the
    /// object's scale × its motion's speed, as retail's
    /// `UpdatePositionInternal` scales the offset origin by `m_scale`
    /// (acclient.c:320014-320020; [`RootMotion::scaled`]). Default ON;
    /// `?remoteRootScale=off` moves every remote at its unscaled speed.
    remote_root_scale_enabled: bool,
    /// OpenAC comparison 2026-10-04 (remote motion D7): a remote body that
    /// leaves the ground flies its own gravity arc in
    /// [`Self::step_remote_position_managers`] (retail runs
    /// `UpdatePhysicsInternal` on every object). `?remoteJumpArc=off`.
    remote_jump_arc_enabled: bool,
    /// OpenAC comparison 2026-10-04 (remote motion D5): remote bodies follow
    /// their client-side MoveTo steer (`?remoteMoveTo=off`).
    remote_moveto_enabled: bool,
    /// R3 moveto-3 (2026-10-08): the remote MoveTo walk runs along the
    /// body's facing and turns only by the aux turn (see
    /// [`USE_REMOTE_MOVETO_FACING`]); `false` = the pre-R3 bearing steer.
    remote_moveto_facing_enabled: bool,
    /// NETSYNC-1 (2026-10-07, Coldeve capture): a remote body KEEPS its
    /// interpreted motion state across a wire position correction
    /// (`?remoteMotionKeep=off`). Retail `MoveOrTeleport`
    /// (acclient.c:323451-323498) never touches the object's
    /// `CMotionInterp`; the reconcile below wipes `motion_state` for every
    /// body, so a remote runner stopped dead after each ~1 Hz
    /// UpdatePosition until its next motion CHANGE. The world state
    /// re-seeds the body from the entity's latest snapshot after each
    /// remote reconcile while this is on (`WorldState::
    /// reconcile_authoritative_body_with_remote`).
    remote_motion_keep_enabled: bool,
    /// NETSYNC-3 (2026-10-07): a remote body turns by its interpreted turn
    /// axis between corrections (`?remoteTurn=off`). See
    /// [`SpatialBody::state_omega_z`] and `step_remote_position_managers`.
    remote_turn_enabled: bool,
    /// D7: per-tick leave-ground (`true`) / hit-ground (`false`) edges of
    /// remote bodies, drained by the wasm tick next to
    /// [`Self::take_remote_stepped_poses`] into the JS airborne event
    /// (retail `CMotionInterp::LeaveGround` / `HitGround`,
    /// acclient.c:344457 / :344429).
    remote_airborne_changes: Vec<(Guid, bool)>,
    /// spawnz (`?remoteSettle`): `(falls started, highest drop m)` since the
    /// last [`Self::take_remote_settle_stats`] (the wasm's console summary).
    remote_settle_stats: (usize, f32),
    /// R3 moveto-4 (2026-10-08 follow-ups): per-tick changes of a remote
    /// body's MoveTo node motion ([`SpatialBody::remote_moveto_motion`]:
    /// the full MotionCommand the remote MoveToManager holds, `0` = none),
    /// recorded by [`Self::note_remote_moveto_motion`] and drained by the
    /// wasm tick next to [`Self::take_remote_airborne_changes`] into the JS
    /// remote MoveTo phase event. Retail's remote animation follows the
    /// node by construction (`MoveToManager::_DoMotion` acclient.c:344753 →
    /// `CMotionInterp::DoInterpretedMotion`).
    /// `(guid, motion, speed)` — the speed rides with the motion since the
    /// MoveTo refactor (phase E, 2026-10-10): the node's own `setMotion`
    /// speed (see [`Self::note_remote_moveto_motion_speed`]).
    remote_moveto_phase_changes: Vec<(Guid, u32, f32)>,
    /// MoveTo refactor phase B (2026-10-10) — `?remoteSpine` (wasm installs
    /// `true` unless `=off`; struct default `false`, like
    /// [`Self::remote_interp_enabled`]). ON: every remote object owns a
    /// retail `MovementManager` ([`Self::remote_movers`]); the wire's
    /// `unpack_movement` runs on it (`WorldState` movement handler), the body
    /// moves by that manager's own interpreted motion through its motion
    /// table ([`root_motion`]), and its MoveToManager steps after the move
    /// (`MovementManager::UseTime`, acclient.c:322879). This replaces core's
    /// `drive_remote_movetos` steer ([`SpatialBody::remote_moveto`]), the D1
    /// constant-speed walk from the wire snapshot and the NETSYNC-3 turn rate
    /// with one motion source. OFF: those legacy lanes, unchanged.
    remote_spine_enabled: bool,
    /// MoveTo refactor phase B — one retail `MovementManager` per remote
    /// object (`CPhysicsObj::movement_manager`, acclient.h:30943), keyed by
    /// guid so a directive survives the body being (re)registered. Pruned by
    /// [`Self::prune_remote_movers`].
    remote_movers: HashMap<Guid, RemoteMover>,
    /// MoveTo refactor phase C (2026-10-10) — `?remoteSweep` (wasm installs
    /// `true` unless `=off`; struct default `false`). ON (with the spine):
    /// a remote moved by its own motion goes through the retail transition
    /// (`spatial::remote_transition`) — walls, objects, step-up/down, and
    /// indoors — instead of the floor sample.
    remote_sweep_enabled: bool,
    /// MoveTo refactor phase G (2026-10-10) — `?targetVoyeur` (wasm installs
    /// `true` unless `=off`; struct default `false`). ON: a MoveTo steers at
    /// what its target REPORTS through retail's TargetManager voyeur
    /// (`motion::target_voyeur`: a predicted position, at most every 0.5 s,
    /// only past 0.5 m) instead of the target's live pose every slice.
    target_voyeur_enabled: bool,
    /// NPC-facing fix (2026-10-11) — `?remoteMoveToBegin` (default
    /// [`USE_REMOTE_MOVETO_BEGIN`]). ON (with the spine): a remote's MoveTo /
    /// TurnTo begins inside the unpack that arms it
    /// ([`Self::begin_remote_moveto`]), as retail's does. OFF: its first node
    /// begins at the next slice's MoveToManager step, a slice late.
    remote_moveto_begin_enabled: bool,
    /// landdefs-terrain-1 (2026-10-08 follow-ups) — `?openSeaWall` (DEFAULT
    /// ON). ON: an entirely-water landblock (all 81 vertices water —
    /// `CLandBlockStruct::CalcWater`, acclient.c:354566) is a wall for
    /// non-viewer, non-missile movers (`CLandCell::find_env_collisions`
    /// :355030-355033) — on the faithful outdoor cell
    /// (`faithful_bridge::build_outdoor_cell`) and, under
    /// `?fallbackWaterRetail`, in the heightfield fallback
    /// (`WorldState::is_entirely_water_cell_at`). Set once at world creation
    /// by the wasm caller; native keeps the default.
    open_sea_wall_enabled: bool,
    /// A2-P3 (2026-06-12, W3+ S9) — O(1) mirror of the LOCAL player
    /// body's sticky target ([`PositionManager::sticky_object_id`]),
    /// kept in sync by [`Self::stick_local_player_to`] /
    /// [`Self::unstick_local_player`] / the timeout in
    /// [`Self::step_local_sticky`]. Lets the entity-pose update sites
    /// route the minimal TargetManager-subset feed
    /// ([`Self::sticky_pose_feed`]) with one compare. `None` whenever
    /// `USE_STICKY_MANAGER` is off (no install site runs) —
    /// byte-identical default behavior.
    local_sticky_target: Option<Guid>,
    /// Melee lane (2026-10-18) — `?stickyLiveTarget` (default
    /// [`USE_STICKY_LIVE_TARGET`]): the LOCAL sticky steers at its target's
    /// live body, not the wire stash ([`Self::local_sticky_live_target`]).
    sticky_live_target_enabled: bool,
    /// A2-P3 R2 (2026-06-12, W3+ S9 Stage R2) — runtime switch for
    /// REMOTE-entity sticky. COMPOSES on top of the A2-P2 triple: set
    /// once at world creation from `?stickyRetail` AND the effective
    /// `?remoteInterp` composite AND the `USE_STICKY_MANAGER` const
    /// (wasm-only caller, same shape as
    /// [`Self::set_remote_interp_enabled`]).
    ///
    /// F5 (2026-07-27) — DEFAULT-DOC CORRECTION. The struct default is
    /// `false`, but every conjunct of that compose rule is ON in a
    /// bare-default wasm load: `parse_sticky_retail_flag` is
    /// `!contains("stickyRetail=off")`, ditto `remoteInterp`,
    /// `unifiedTick` and `wireStatePacks`, and `USE_STICKY_MANAGER` is
    /// `true`. So REMOTE sticky already runs by default and the JS F3-4
    /// glue is already handing rows over — the previous wording said the
    /// opposite. `=off` on any conjunct restores the glue path.
    remote_sticky_enabled: bool,
    /// A2-P3 R2 — holder guid → sticky target guid for REMOTE entities
    /// (retail keeps this on each `CPhysicsObj`'s own StickyManager;
    /// this map is the scene-level index so the per-slice step and the
    /// target-pose resolution don't scan every body). Entries are
    /// removed on unstick, on the 1.0 s retail timeout
    /// (acclient.c:388605-388620), and on entity removal.
    /// holder → (target, holder radius, target radius). The radii are the
    /// retail `cylinder_distance_no_z` inputs of `StickyManager::adjust_offset`
    /// (OpenAC comparison 2026-10-04, remote motion D6; were both 0.0).
    remote_sticky_targets: HashMap<Guid, (Guid, f32, f32)>,
    /// A2-P3 R2 — per-tick set of remote bodies whose pose was
    /// sticky-stepped this frame; drained next to
    /// [`Self::take_remote_stepped_poses`] so the wasm export can flag
    /// those rows (JS applies the sticky heading + clears the F3-4
    /// glue for FLAGGED rows ONLY — the self-degrading compose rule:
    /// no flagged rows ⇒ the glue path stays armed).
    remote_sticky_stepped: HashSet<Guid>,
    /// Physics-parity 2026-07-03 (dossier A F9/F14) — runtime switch
    /// for the retail LOCAL position lattice (`?retailLeash`): every
    /// accepted self position echo re-arms `ConstrainTo`
    /// (acclient.c:145209-145214), `InterpolateTo` installs only under
    /// server control WITH contact (:145215-145218), teleports constrain
    /// + zero velocity (:145196-145207), and the constraint survives
    /// interp completion ([`PositionManager::set_retail_leash`]).
    /// Default `false` = the shipped `USE_RETAIL_INTERPOLATE` arm,
    /// byte-identical.
    local_retail_leash: bool,
    /// Retail `CommandInterpreter` server-control MIRROR for the LOCAL
    /// player (`controlled_by_server`, raised by LoseControlToServer on
    /// MoveTo/TurnTo directives, dropped by TakeControl). Bug-A
    /// correction (2026-07-03): this is NOT the routine-arm
    /// InterpolateTo gate — retail's ctor pins `controlled_by_server`
    /// TRUE from login (0x6b3e46) and gates the echo pull on
    /// `UsePositionFromServer` instead (vtable slot 8 = 0x803d20 at
    /// acclient.c:145213). The mirror stays load-bearing for FU-A/FU-C
    /// and, until the gate flips, for the legacy pull arm.
    local_server_controlled: bool,
    /// Cast-movement fix 3 (2026-10-11) — `?castTakesControl=on` (OPT-IN: the
    /// wasm installs `true` only with `=on`; struct default `false`). Shipped
    /// default-on first and flipped off the same day: the release deferral
    /// below kept a `?slideCast` strafe going after its key was let go, until
    /// the next key press. ON: EVERY accepted
    /// non-autonomous motion message for the local player hands control to
    /// the server, as retail does — `CPhysics::SetObjectMovement` returns 1
    /// for any applied non-autonomous movement on the player
    /// (acclient.c:311149-311193) and the dispatcher then runs
    /// `CommandInterpreter::LoseControlToServer` (:392779-392781,
    /// :392827-392828), cast gestures and other General (`Invalid`)
    /// envelopes included. While the server holds control a key RELEASE is
    /// only recorded (`HandleKeyboardCommand` :717284) and a PRESS takes it
    /// back (`TakeControlFromServer` :716934), so a release mid-cast is
    /// deferred — the X + Up toggle of the PvP "return slide". The
    /// gesture's end reclaims only while some key is still held
    /// (`CommandInterpreter::UseTime` :717595); with none held, the body
    /// keeps the last server state until the next press. OFF: only
    /// MoveTo/TurnTo directives take control (the FU5 shape).
    ///
    /// Defaults `false` here (native); the browser installs
    /// `?castTakesControl`, DEFAULT-ON since the 2026-10-11 cast-movement
    /// decision, paired with `?slideCast` OFF (carrier split, as
    /// `local_retail_leash`).
    general_motion_takes_control: bool,
    /// Bug-A leash echo gate (2026-07-03): when `true`, the local
    /// leash arm's InterpolateTo pull gates on
    /// [`Self::local_use_position_from_server`] (the retail predicate,
    /// acclient.c:145213 → :717529) instead of the control mirror.
    /// Seeded from [`USE_LEASH_ECHO_GATE`]; the browser rides
    /// `?leashEchoGate`.
    leash_echo_gate: bool,
    /// The interp's `CommandInterpreter::UsePositionFromServer` mirror
    /// (`autonomy_level != 2`, acclient.c:717529). Autonomy is pinned 2
    /// (ADJ-6) so this stays `false` — a fully-autonomous retail player
    /// ignores routine broadcast position echoes even while the control
    /// mirror is up. The setter is the autonomy lattice's landing pad.
    local_use_position_from_server: bool,
    /// COMBAT-RADII (2026-07-28, `?combatRadii=off`) — runtime switch for
    /// SIZE-AWARE combat standoffs. Retail resolves BOTH radii from the
    /// objects' `CPartArray` before installing a stick or a MoveTo
    /// (`CPhysicsObj::stick_to_object` acclient.c:319725-319763,
    /// `CPhysicsObj::MoveToObject` :319767-319825, each reading
    /// `CPartArray::GetRadius`/`GetHeight` = `setup->radius/height *
    /// scale.z`, :325382-325391); `0.0` is only the CPartArray-null
    /// fallback. Our port shipped `0.0` for BOTH radii permanently
    /// (the old "spec S9 OPEN Q3: no client-side physics-radius source"
    /// comments), so `StickyManager::adjust_offset`'s
    /// `planar − my_radius − target_radius − 0.3` collapsed to
    /// `planar − 0.3` — the player was dragged to 0.3 m from the
    /// target's CENTER regardless of size (tusker-sized creatures
    /// swallowed the player whole).
    ///
    /// Struct default is `false` (native/tests unchanged); the wasm
    /// caller installs `parse_combat_radii_flag` at world creation,
    /// which is `!search.contains("combatRadii=off")` — ON by default in
    /// the browser.
    combat_radii_enabled: bool,
    /// COMBAT-RADII — the LOCAL player's `CPartArray::GetRadius`
    /// (`setup->radius * scale.z`). Seeded from
    /// [`super::transition::PLAYER_PART_RADIUS`] = the human-body Setup
    /// `0x0200_0001` `.radius` FIELD (0.6788225, measured from the base
    /// `client_portal.dat` 2026-07-28) at the player's `scale.z = 1.0`.
    ///
    /// NOT [`super::PLAYER_CAPSULE_RADIUS`] (0.4): despite that
    /// constant's doc claiming otherwise, 0.4 is a hand-tuned
    /// swept-circle figure and matches neither `.radius` (0.6788225) nor
    /// the Setup's collision spheres (0.48). Seeding from it would
    /// under-shoot every standoff by ~28 cm. Settable so a future
    /// non-1.0 player scale can override it; see the residual note on
    /// [`Self::set_local_player_part_radius`].
    local_player_part_radius: f32,
    /// COMBAT-RADII — UNCONDITIONAL reachability probe, bumped on every
    /// combat-dims resolution attempt (`WorldState::combat_part_dims`)
    /// and on every local sticky slice, OUTSIDE the
    /// [`Self::combat_radii_enabled`] gate. Same rationale as
    /// `scenery_arm_evals`: a gated counter cannot distinguish "flag
    /// off" from "arm in dead code". Read via
    /// `SessionHandle.combatRadiiStats()`.
    combat_radii_evals: DiagCounter,
    /// COMBAT-RADII — how many of those resolutions produced a REAL
    /// per-setup radius (Setup resident + `0x02xxxxxx` gfx id). Nonzero
    /// ⇒ the DAT-backed source is live, not just the residency
    /// fallback.
    combat_radii_resolved: DiagCounter,
}

/// A2-P3 (2026-06-12, W3+ S9) — outcome of one
/// [`SpatialScene::step_local_sticky`] slice.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum LocalStickyStep {
    /// No sticky target (or its pose is not fed yet) — pose unchanged.
    Inactive,
    /// The 1.0 s sticky window expired this slice and cleared the
    /// target (acclient.c:388605-388620). The owner must also clear the
    /// server-controlled projection (ACE `ClearTarget → cancel_moveto`,
    /// StickyManager.cs:38-40) — pose unchanged this slice.
    TimedOut,
    /// The sticky pull stepped the working pose (XY + heading; z
    /// untouched by construction, acclient.c:388557).
    Stepped(WorldPosition),
}

impl Default for SpatialScene {
    fn default() -> Self {
        Self::new()
    }
}

impl SpatialScene {
    pub fn new() -> Self {
        Self::new_with_physics(Arc::new(BasicSpatialPhysics))
    }

    pub fn new_with_physics(physics: Arc<dyn SpatialPhysics>) -> Self {
        Self {
            landblock_map: HashMap::new(),
            entity_poses: HashMap::new(),
            body_store: BodySamplingStore::default(),
            physics,
            building_aabb_index: Arc::new(HashMap::new()),
            cell_portal_graph: Arc::new(HashMap::new()),
            cell_adjacency: Arc::new(HashMap::new()),
            cell_aabbs: Arc::new(HashMap::new()),
            cell_seen_outside: Arc::new(HashMap::new()),
            cell_physics_index: Arc::new(HashMap::new()),
            cell_physics_bsp: Arc::new(HashMap::new()),
            cell_static_physics_bsp: Arc::new(HashMap::new()),
            envcell_statics_source: Arc::new(HashMap::new()),
            cell_membership: Arc::new(HashMap::new()),
            cell_portal_polygons: Arc::new(HashMap::new()),
            door_part_index: HashMap::new(),
            open_door_exclusion_aabbs: HashMap::new(),
            building_origins: Arc::new(HashMap::new()),
            building_transit_cells: Arc::new(HashMap::new()),
            building_portal_landblocks: Arc::new(HashSet::new()),
            cell_restrictions: Arc::new(HashMap::new()),
            landcell_restrictions: Arc::new(HashMap::new()),
            building_bsps: Arc::new(HashMap::new()),
            setup_collision_shapes: Arc::new(HashMap::new()),
            statics_aabb_index: Arc::new(HashMap::new()),
            statics_physics_bsp: Arc::new(HashMap::new()),
            dynamic_building_bsps: Arc::new(HashMap::new()),
            scenery_colliders: Arc::new(HashMap::new()),
            scenery_narrow_hits: DiagCounter::new(0),
            exit_bfs_overflows: DiagCounter::new(0),
            scenery_arm_evals: DiagCounter::new(0),
            terrain_plane_frame_arm_evals: DiagCounter::new(0),
            envcell_static_overlap_arm_evals: DiagCounter::new(0),
            collision_stamp: CollisionRevStamp::fresh(),
            building_physics_index: Arc::new(HashMap::new()),
            terrain_heights: Arc::new(HashMap::new()),
            terrain_water_codes: Arc::new(HashMap::new()),
            landblock_collision_parts: HashMap::new(),
            sky_desc: None,
            remote_interp_enabled: false,
            remote_stepped_poses: HashMap::new(),
            remote_root_motion_enabled: true,
            remote_root_scale_enabled: true,
            remote_jump_arc_enabled: true,
            remote_moveto_enabled: true,
            remote_moveto_facing_enabled: USE_REMOTE_MOVETO_FACING,
            remote_motion_keep_enabled: true,
            remote_turn_enabled: true,
            remote_airborne_changes: Vec::new(),
            remote_settle_stats: (0, 0.0),
            remote_moveto_phase_changes: Vec::new(),
            remote_spine_enabled: false,
            remote_sweep_enabled: false,
            target_voyeur_enabled: false,
            remote_moveto_begin_enabled: USE_REMOTE_MOVETO_BEGIN,
            remote_movers: HashMap::new(),
            open_sea_wall_enabled: true,
            local_sticky_target: None,
            sticky_live_target_enabled: USE_STICKY_LIVE_TARGET,
            remote_sticky_enabled: false,
            remote_sticky_targets: HashMap::new(),
            remote_sticky_stepped: HashSet::new(),
            local_retail_leash: false,
            local_server_controlled: false,
            general_motion_takes_control: false,
            leash_echo_gate: USE_LEASH_ECHO_GATE,
            local_use_position_from_server: false,
            combat_radii_enabled: false,
            local_player_part_radius: super::transition::PLAYER_PART_RADIUS,
            combat_radii_evals: DiagCounter::new(0),
            combat_radii_resolved: DiagCounter::new(0),
        }
    }

    /// PERF Fix 2 (2026-07-23): invalidate the faithful bridge's persistent
    /// built-cell handle cache. MUST be called by every `&mut self` method
    /// that mutates a table `faithful_bridge`'s `build_cell_inner` /
    /// `build_outdoor_cell` / `get_landcell` reads: `cell_physics_bsp`,
    /// `cell_static_physics_bsp`, `cell_membership`, `cell_adjacency`,
    /// `cell_aabbs`, `terrain_heights`, `terrain_water_codes`,
    /// `statics_physics_bsp`. Missing a call site ⇒ STALE collision geometry
    /// (walk-through / phantom walls); an extra call ⇒ only a spurious cache
    /// rebuild.
    #[inline]
    fn bump_collision_rev(&mut self) {
        self.collision_stamp.rev = self.collision_stamp.rev.wrapping_add(1);
    }

    /// PERF Fix 2 (2026-07-23): `(scene_id, rev)` validity key for the
    /// faithful bridge's thread-local built-cell cache. Different scene
    /// instance OR any collision-geometry mutation ⇒ different key ⇒ the
    /// cache clears itself.
    pub fn collision_cache_key(&self) -> (u64, u64) {
        (self.collision_stamp.scene_id, self.collision_stamp.rev)
    }

    /// Physics-parity 2026-07-03: flip the retail LOCAL lattice switch
    /// (see the field doc). Wasm caller wires `?retailLeash`.
    pub fn set_local_retail_leash(&mut self, enabled: bool) {
        self.local_retail_leash = enabled;
    }

    pub fn local_retail_leash(&self) -> bool {
        self.local_retail_leash
    }

    /// Retail `cmdinterp` server-control predicate feed (see the field
    /// doc) — call on TakeControlFromServer/LoseControl transitions.
    pub fn set_local_server_controlled(&mut self, controlled: bool) {
        self.local_server_controlled = controlled;
    }

    /// FU5: the `controlled_by_server` mirror (see the field doc — NOT
    /// the routine-arm echo-pull gate; that is `UsePositionFromServer`).
    pub fn local_server_controlled(&self) -> bool {
        self.local_server_controlled
    }

    /// Cast-movement fix 3 — install `?castTakesControl` (see the field doc).
    pub fn set_general_motion_takes_control(&mut self, enabled: bool) {
        self.general_motion_takes_control = enabled;
    }

    /// True when every non-autonomous self motion hands control to the
    /// server (see the field doc).
    pub fn general_motion_takes_control(&self) -> bool {
        self.general_motion_takes_control
    }

    /// Bug-A leash echo gate switch (see the field doc). Wasm caller
    /// wires `?leashEchoGate`.
    pub fn set_leash_echo_gate(&mut self, enabled: bool) {
        self.leash_echo_gate = enabled;
    }

    /// Feed for the interp's `UsePositionFromServer` mirror
    /// (acclient.c:717529). No live caller sets `true` today — autonomy
    /// is pinned 2 (ADJ-6); wire this from `SetAutonomyLevel` when the
    /// autonomy lattice lands.
    pub fn set_local_use_position_from_server(&mut self, use_server: bool) {
        self.local_use_position_from_server = use_server;
    }

    /// FU5 — retail `CPhysicsObj::StopInterpolating` as called by
    /// `TakeControlFromServer` (acclient.c:716950): stops the body's
    /// interpolation WITHOUT unconstraining — the leash survives
    /// (disarm is `UnConstrain`/re-`ConstrainTo` only, :389417).
    pub fn stop_interpolation_only(&mut self, body_id: SpatialBodyId) {
        if let Some(body) = self.body_store.body_mut(body_id) {
            body.position_manager.interpolation.stop_interpolating();
        }
    }

    /// Physics-parity 2026-07-03 (dossier A F9b / B rows 31/42): scale
    /// a LOCAL-player per-slice movement delta through the armed
    /// constraint — retail's `PositionManager::adjust_offset` runs on
    /// EVERY frame offset while the leash is armed, walking included
    /// (acclient.c:388287-388304 chained at :320029); the travel budget
    /// accumulates each slice (scale gated on contact, accumulation
    /// not). Passthrough unless `local_retail_leash` AND the body's
    /// constraint is armed — byte-identical flag-off.
    pub fn constrain_local_manual_delta(
        &mut self,
        body_id: SpatialBodyId,
        delta: Vector3,
    ) -> Vector3 {
        if !self.local_retail_leash {
            return delta;
        }
        let Some(body) = self.body_store.body_mut(body_id) else {
            return delta;
        };
        if !body.position_manager.constraint.is_constrained() {
            return delta;
        }
        let on_contact = body.contact.grounded().unwrap_or(true);
        body.position_manager.constraint.adjust_offset(delta, on_contact)
    }

    /// F10 (2026-07-03, dossier B row 42): the LOCAL player's COMPOSED
    /// per-slice `PositionManager::adjust_offset` chain — interp
    /// REPLACES the intended offset, sticky replaces the planar half +
    /// heading, constraint scales and accumulates ONCE on the final
    /// composed offset, then the interp drain runs
    /// (acclient.c:388287-388304 chained at :320029, BEFORE the
    /// transition validates the move). Supersedes the split
    /// [`Self::constrain_local_manual_delta`] +
    /// [`Self::step_force_position_interpolation`] +
    /// [`Self::step_local_sticky`] trio for chain-owned frames — the
    /// caller must skip those while this returns `Some` (one window
    /// advance / one budget accumulate / one timeout tick per frame).
    ///
    /// `None` (ZERO side effects) unless `local_retail_leash` is armed
    /// AND the body exists — byte-identical flag-off; the split sites
    /// keep owning the frame.
    #[allow(clippy::too_many_arguments)]
    pub fn adjust_local_offset_chain(
        &mut self,
        body_id: SpatialBodyId,
        current: WorldPosition,
        intended_offset: Vector3,
        quantum: f32,
        interp_max_speed: f32,
        sticky_max_speed: f32,
        on_contact: bool,
    ) -> Option<super::position_manager::OffsetChainOutcome> {
        if !self.local_retail_leash {
            return None;
        }
        // COMBAT-RADII (2026-07-28) — same `my_radius` source as
        // `step_local_sticky` (retail `CPartArray::GetRadius` on the
        // sticking object); `?combatRadii=off` restores the `0.0`
        // CPartArray-null fallback (acclient.c:319756-319763).
        let local_part_radius = self.local_player_part_radius();
        // Melee lane (2026-10-18): the sticky slot steers at the target's
        // live body (`?stickyLiveTarget`, see `local_sticky_live_target`).
        let live_target = self.local_sticky_live_target();
        let body = self.body_store.body_mut(body_id)?;
        if let Some((target, pose)) = live_target {
            body.position_manager.sticky_refresh_live_target(target, pose);
        }
        let outcome = body.position_manager.adjust_offset_chain(
            current,
            intended_offset,
            quantum,
            interp_max_speed,
            sticky_max_speed,
            local_part_radius,
            on_contact,
        );
        if outcome.sticky_timed_out {
            // Mirror `step_local_sticky`'s timeout bookkeeping so the
            // pose-feed routing compare stays coherent.
            self.local_sticky_target = None;
        }
        Some(outcome)
    }

    // === COMBAT-RADII (2026-07-28) — size-aware standoffs. ==============

    /// Flip the size-aware combat-standoff switch (see the
    /// `combat_radii_enabled` field doc). Installed once at world
    /// creation by the wasm caller from `?combatRadii`.
    pub fn set_combat_radii_enabled(&mut self, enabled: bool) {
        self.combat_radii_enabled = enabled;
    }

    /// The size-aware combat-standoff switch.
    pub fn combat_radii_enabled(&self) -> bool {
        self.combat_radii_enabled
    }

    /// Override the LOCAL player's `CPartArray::GetRadius`
    /// (`setup->radius * scale.z`). RESIDUAL: nothing calls this today —
    /// the player's Setup is always `0x0200_0001` at `scale.z = 1.0`, so
    /// the [`super::transition::PLAYER_PART_RADIUS`] seed IS the retail
    /// value. A future scaled/polymorphed player (a non-1.0 wire
    /// `obj_scale`, or a Setup swap) would install its own here.
    pub fn set_local_player_part_radius(&mut self, radius: f32) {
        if radius.is_finite() && radius >= 0.0 {
            self.local_player_part_radius = radius;
        }
    }

    /// The LOCAL player's physics radius as the sticky/MoveTo cylinder
    /// metric sees it — `0.0` (the retail CPartArray-null fallback,
    /// acclient.c:319756-319763) while the flag is off, so `=off` is
    /// byte-identical to the pre-2026-07-28 standoff.
    pub fn local_player_part_radius(&self) -> f32 {
        if self.combat_radii_enabled {
            self.local_player_part_radius
        } else {
            0.0
        }
    }

    /// COMBAT-RADII — record that a combat-dims resolution site ran.
    /// Called UNCONDITIONALLY, outside the enable gate (see the
    /// `combat_radii_evals` field doc).
    #[inline]
    pub fn note_combat_radii_eval(&self) {
        self.combat_radii_evals
            .set(self.combat_radii_evals.get().wrapping_add(1));
    }

    /// COMBAT-RADII — record that a resolution produced a REAL
    /// per-setup radius (not the residency fallback).
    #[inline]
    pub fn note_combat_radii_resolved(&self) {
        self.combat_radii_resolved
            .set(self.combat_radii_resolved.get().wrapping_add(1));
    }

    /// `(evals, resolved)` — the COMBAT-RADII reachability counters.
    pub fn combat_radii_counters(&self) -> (u64, u64) {
        (
            self.combat_radii_evals.get(),
            self.combat_radii_resolved.get(),
        )
    }

    /// A2-P2: flip the remote-driver runtime switch (see the field doc).
    pub fn set_remote_interp_enabled(&mut self, enabled: bool) {
        self.remote_interp_enabled = enabled;
    }

    /// A2-P2: the remote-driver runtime switch.
    pub fn remote_interp_enabled(&self) -> bool {
        self.remote_interp_enabled
    }

    /// A2-P2: drain the per-tick remote stepped-pose ledger (guid →
    /// stepped pose). Called by the wasm TickMovement arm after the
    /// spine tick; empty whenever the flag is off or no remote manager
    /// stepped this frame.
    pub fn take_remote_stepped_poses(&mut self) -> Vec<(Guid, WorldPosition)> {
        self.remote_stepped_poses.drain().collect()
    }

    /// A2-P3 R2: flip the REMOTE sticky runtime switch (see the field
    /// doc — caller must already have folded in the `?remoteInterp=on`
    /// composite AND `USE_STICKY_MANAGER`).
    pub fn set_remote_sticky_enabled(&mut self, enabled: bool) {
        self.remote_sticky_enabled = enabled;
    }

    /// A2-P3 R2: the REMOTE sticky runtime switch.
    pub fn remote_sticky_enabled(&self) -> bool {
        self.remote_sticky_enabled
    }

    /// `?remoteRootMotion=off` escape for the D1 per-slice remote root motion.
    pub fn set_remote_root_motion_enabled(&mut self, enabled: bool) {
        self.remote_root_motion_enabled = enabled;
    }

    /// motion-remote-1 — install `?remoteRootScale` (see the field doc).
    pub fn set_remote_root_scale_enabled(&mut self, enabled: bool) {
        self.remote_root_scale_enabled = enabled;
    }

    /// True when the spine scales remote root motion by the object's scale.
    pub fn remote_root_scale_enabled(&self) -> bool {
        self.remote_root_scale_enabled
    }

    /// `?remoteJumpArc=off` escape for the D7 remote gravity arc.
    pub fn set_remote_jump_arc_enabled(&mut self, enabled: bool) {
        self.remote_jump_arc_enabled = enabled;
    }

    /// `?remoteMoveTo=off` escape for the D5 remote MoveTo steer.
    pub fn set_remote_moveto_enabled(&mut self, enabled: bool) {
        self.remote_moveto_enabled = enabled;
    }

    /// MoveTo refactor phase B — install `?remoteSpine` (see the field doc).
    pub fn set_remote_spine_enabled(&mut self, enabled: bool) {
        self.remote_spine_enabled = enabled;
        if !enabled {
            self.remote_movers.clear();
        }
    }

    /// MoveTo refactor phase G — install `?targetVoyeur` (see the field doc).
    pub fn set_target_voyeur_enabled(&mut self, enabled: bool) {
        self.target_voyeur_enabled = enabled;
    }

    /// Melee lane (2026-10-18) — install `?stickyLiveTarget` (see
    /// [`USE_STICKY_LIVE_TARGET`]). Set once at world creation by the wasm
    /// caller; native keeps the const.
    pub fn set_sticky_live_target_enabled(&mut self, enabled: bool) {
        self.sticky_live_target_enabled = enabled;
    }

    /// The `?stickyLiveTarget` switch.
    pub fn sticky_live_target_enabled(&self) -> bool {
        self.sticky_live_target_enabled
    }

    /// NPC-facing fix (2026-10-11) — install `?remoteMoveToBegin` (see the
    /// field doc; default [`USE_REMOTE_MOVETO_BEGIN`]).
    pub fn set_remote_moveto_begin_enabled(&mut self, enabled: bool) {
        self.remote_moveto_begin_enabled = enabled;
    }

    /// True when MoveTos track their target through the voyeur.
    pub fn target_voyeur_enabled(&self) -> bool {
        self.target_voyeur_enabled
    }

    /// MoveTo refactor phase G — retail `CPhysicsObj::get_velocity` for any
    /// body: a remote's realized `cached_velocity` (the spine step), the
    /// local player's solved velocity; zero for an unknown guid.
    pub fn realized_velocity(&self, guid: Guid) -> Vector3 {
        if let Some(body) = self.body_store.body(SpatialBodyId::Entity(guid)) {
            return body.cached_velocity;
        }
        if let Some(body) = self.body_store.body(SpatialBodyId::LocalPlayer(guid)) {
            return body.velocity;
        }
        Vector3::zero()
    }

    /// MoveTo refactor phase C — install `?remoteSweep` (see the field doc).
    pub fn set_remote_sweep_enabled(&mut self, enabled: bool) {
        self.remote_sweep_enabled = enabled;
    }

    /// True when the spine's remote moves go through the transition.
    pub fn remote_sweep_active(&self) -> bool {
        self.remote_sweep_enabled && self.remote_spine_active()
    }

    /// True when remote objects run on their own movement managers (the
    /// switch AND the remote body driver that steps them).
    pub fn remote_spine_active(&self) -> bool {
        self.remote_spine_enabled && self.remote_interp_enabled
    }

    /// MoveTo refactor phase B — `MovementManager::unpack_movement` for a
    /// REMOTE object on its own manager (created on first use). `dims` are
    /// the object's own CPartArray radius/height; `motion_table_id` its
    /// table. Returns the unpack effects (the case-0 sticky guid) for the
    /// caller, which owns the radius lookups an install needs.
    #[allow(clippy::too_many_arguments)]
    pub fn apply_remote_movement(
        &mut self,
        guid: Guid,
        data: &MovementEventData,
        target_exists: bool,
        object_radius: f32,
        object_height: f32,
        motion_table_id: Option<u32>,
        dims: (f32, f32),
    ) -> UnpackEffects {
        let mover = self.remote_movers.entry(guid).or_default();
        mover.motion_table_id = motion_table_id;
        mover.radius = dims.0;
        mover.height = dims.1;
        let effects =
            mover
                .movement
                .apply_unpacked_movement(data, target_exists, object_radius, object_height);
        let run_rate = mover
            .movement
            .motion_interp_ref()
            .map(|interp| interp.my_run_rate)
            .unwrap_or(1.0);
        let moving_to = mover.movement.is_moveto_active();
        if let Some(body) = self.body_store.body_mut(SpatialBodyId::Entity(guid)) {
            body.my_run_rate = run_rate;
            body.remote_moving_to = moving_to;
        }
        // NPC-facing fix (2026-10-11): retail begins the directive inside
        // this unpack (`?remoteMoveToBegin`, see `USE_REMOTE_MOVETO_BEGIN`).
        if moving_to && self.remote_moveto_begin_enabled {
            self.begin_remote_moveto(guid, Instant::now());
        }
        effects
    }

    /// NPC-facing fix (2026-10-11) — `?remoteMoveToBegin`: a remote's freshly
    /// armed MoveTo / TurnTo begins in the unpack that armed it, as retail's
    /// does (see [`USE_REMOTE_MOVETO_BEGIN`]). The deferred entry build and
    /// `BeginNextNode` run now, against the body's pose and the target's live
    /// pose — the first answer retail's TargetManager sends is that pose too
    /// (`AddVoyeur` → `SendVoyeurUpdate` with `m_position`,
    /// acclient.c:328300 / :328092). A turn node's TurnRight is then on the
    /// interp before the next slice's root motion, so the slice that follows
    /// already turns the body. Nothing time-driven runs here: the completion
    /// pump and the voyeur's cadence stay on the slice
    /// ([`Self::step_remote_movers`]). A body the scene does not hold or that
    /// is off the ground, or a target it cannot resolve (the slice cancels
    /// 0x37), leave the begin to the slice as before.
    fn begin_remote_moveto(&mut self, guid: Guid, now: Instant) {
        let Some((pose, on_contact, interpolating)) = self.remote_moveto_view(guid) else {
            return;
        };
        let target = self
            .remote_movers
            .get(&guid)
            .and_then(|mover| mover.movement.moveto_directive_target());
        let target_pose = target.and_then(|t| self.resolve_remote_sticky_target_pose(t));
        if target.is_some() && target_pose.is_none() {
            return;
        }
        let Some(mover) = self.remote_movers.get_mut(&guid) else {
            return;
        };
        let view = MoveToView {
            on_walkable_contact: on_contact,
            self_pos: pose,
            self_radius: mover.radius,
            self_height: mover.height,
            target_pos: target_pose,
            motions_pending: mover.movement.moveto_motions_pending(),
            is_interpolating: interpolating,
            now,
        };
        let mut effects = MotionSideEffects::default();
        let out = mover.movement.use_time_moveto(&view, &mut effects);
        self.apply_remote_moveto_step(guid, Some(out));
    }

    /// MoveTo refactor phase B — a remote object's movement manager.
    pub fn remote_mover(&self, guid: Guid) -> Option<&RemoteMover> {
        self.remote_movers.get(&guid)
    }

    /// MoveTo refactor phase B — the renderer's `AnimationDone` for a remote
    /// object, on that object's OWN `MotionTableManager` (retail
    /// `AnimDoneHook::Execute` → `CPhysicsObj::Hook_AnimDone` →
    /// `CPartArray::AnimationDone`, acclient.c:342336 → :317087 → :325080).
    /// `false` = the object has no mover (the caller's legacy route).
    /// Unstick requests are dropped, as the registry route did (spec §7 OQ-3).
    pub fn remote_mover_animation_done(&mut self, guid: Guid, success: bool) -> bool {
        let Some(mover) = self.remote_movers.get_mut(&guid) else {
            return false;
        };
        let _ = mover.movement.animation_done(success);
        true
    }

    /// MoveTo refactor phase B — `MovementManager::HandleExitWorld` for a
    /// remote object (acclient.c:322215-322220, :339411-339417).
    pub fn remote_mover_exit_world(&mut self, guid: Guid) -> bool {
        let Some(mover) = self.remote_movers.get_mut(&guid) else {
            return false;
        };
        let _ = mover.movement.handle_exit_world();
        true
    }

    /// The remote sticky source decision (`remote_motion_sticky_target`):
    /// a client-side MoveTo — the D5 pump or the spine — sticks a
    /// sticky-bit MoveToObject on arrival.
    pub fn remote_moveto_sticks_on_arrival(&self) -> bool {
        self.remote_moveto_active() || self.remote_spine_active()
    }

    /// MoveTo refactor phase B — drop the movement managers of objects the
    /// world no longer holds (retail destroys the object with its managers,
    /// `CObjectMaint::UseTime` acclient.c:310246-310278).
    pub fn prune_remote_movers(&mut self, keep: impl Fn(Guid) -> bool) {
        self.remote_movers.retain(|guid, _| keep(*guid));
    }

    /// R3 moveto-3 escape (`false` = the pre-R3 bearing steer: walk along
    /// the direct bearing, turn continuously toward it, no interp gate).
    /// Default [`USE_REMOTE_MOVETO_FACING`]; no URL flag plumbed yet.
    pub fn set_remote_moveto_facing_enabled(&mut self, enabled: bool) {
        self.remote_moveto_facing_enabled = enabled;
    }

    /// `?remoteMotionKeep=off` escape for NETSYNC-1 (remote bodies keep
    /// their motion state across position corrections).
    pub fn set_remote_motion_keep_enabled(&mut self, enabled: bool) {
        self.remote_motion_keep_enabled = enabled;
    }

    /// True when a remote reconcile must re-seed the body's motion state
    /// (the switch AND the remote body driver whose walk reads it).
    pub fn remote_motion_keep_active(&self) -> bool {
        self.remote_motion_keep_enabled && self.remote_interp_enabled
    }

    /// `?remoteTurn=off` escape for NETSYNC-3 (remote bodies turn by their
    /// interpreted turn axis between corrections).
    pub fn set_remote_turn_enabled(&mut self, enabled: bool) {
        self.remote_turn_enabled = enabled;
    }

    /// NETSYNC-3: install a remote body's motion-table TurnRight omega z
    /// (`None` = unresolved → the player-table fallback).
    pub fn set_remote_turn_omega(&mut self, body_id: SpatialBodyId, omega_z: Option<f32>) {
        if let Some(body) = self.body_store.body_mut(body_id) {
            body.remote_turn_omega_z = omega_z;
        }
    }

    /// True when the remote MoveTo pump should run (the switch AND the
    /// remote body driver that realizes its steer).
    pub fn remote_moveto_active(&self) -> bool {
        self.remote_moveto_enabled && self.remote_interp_enabled
    }

    /// True when remote bodies fly their own arc (the arc switch AND the
    /// remote body driver that steps it). The wasm VectorUpdate arm uses
    /// this to retire its legacy |vz| airborne heuristic.
    pub fn remote_jump_arc_active(&self) -> bool {
        self.remote_jump_arc_enabled && self.remote_interp_enabled
    }

    /// landdefs-terrain-1: install `?openSeaWall` (see the field doc). Bumps
    /// the collision revision so no cached outdoor cell keeps the old block
    /// water type.
    pub fn set_open_sea_wall_enabled(&mut self, enabled: bool) {
        if self.open_sea_wall_enabled != enabled {
            self.open_sea_wall_enabled = enabled;
            self.bump_collision_rev();
        }
    }

    /// landdefs-terrain-1: whether the open-sea wall is on.
    pub fn open_sea_wall_enabled(&self) -> bool {
        self.open_sea_wall_enabled
    }

    /// D7: drain this tick's remote leave-ground / hit-ground edges.
    pub fn take_remote_airborne_changes(&mut self) -> Vec<(Guid, bool)> {
        std::mem::take(&mut self.remote_airborne_changes)
    }

    /// R3 moveto-4: drain this tick's remote MoveTo phase edges
    /// (`(guid, motion)`, `motion` = the full MotionCommand the remote
    /// MoveToManager node now holds, `0` = none). See
    /// [`Self::note_remote_moveto_motion`].
    pub fn take_remote_moveto_phase_changes(&mut self) -> Vec<(Guid, u32)> {
        std::mem::take(&mut self.remote_moveto_phase_changes)
            .into_iter()
            .map(|(guid, motion, _speed)| (guid, motion))
            .collect()
    }

    /// MoveTo refactor phase E — the phase edges with the speed the rig
    /// plays each node motion at (the wasm drain's form).
    pub fn take_remote_moveto_phase_changes_with_speed(&mut self) -> Vec<(Guid, u32, f32)> {
        std::mem::take(&mut self.remote_moveto_phase_changes)
    }

    /// A2-P3 R2: drain the per-tick sticky-stepped guid set (drained by
    /// the wasm TickMovement arm next to
    /// [`Self::take_remote_stepped_poses`] to flag the export rows).
    pub fn take_remote_sticky_stepped(&mut self) -> HashSet<Guid> {
        std::mem::take(&mut self.remote_sticky_stepped)
    }

    /// Workstream Sky-B: install a parsed SkyDesc + GameTime onto the
    /// scene. Called once per session by the wasm bundle's
    /// `populateSkyDescFromRegion` after fetching Region `0x13000000`
    /// from the dat catalog. Idempotent — subsequent calls overwrite
    /// (Region descriptors don't change mid-session, but the API
    /// doesn't enforce this; out-of-order populates land cleanly).
    pub fn set_sky_desc(
        &mut self,
        sky_desc: SkyDesc,
        game_time: holtburger_dat::file_type::GameTime,
    ) {
        self.sky_desc = Some(Box::new((sky_desc, game_time)));
    }

    /// Workstream Sky-B: read access to the parsed SkyDesc + GameTime.
    /// `None` until `set_sky_desc` lands.
    pub fn sky_desc(&self) -> Option<&(SkyDesc, holtburger_dat::file_type::GameTime)> {
        self.sky_desc.as_deref()
    }

    /// Workstream Sky-B: predicate for the populator's idempotency
    /// gate — `true` once the SkyDesc has landed at least once.
    pub fn has_sky_desc(&self) -> bool {
        self.sky_desc.is_some()
    }

    /// Phase 6 step B: register one per-part building AABB into the
    /// cell that contains the AABB's centre. JS calls this once per
    /// `(building, part)` after `fetchBuildingPlacement` resolves the
    /// per-part bake; the wasm bundle wraps it through
    /// `SessionHandle::populate_building_aabb`.
    pub fn insert_building_aabb(&mut self, cell_id: u32, entry: BuildingAabbEntry) {
        Arc::make_mut(&mut self.building_aabb_index)
            .entry(cell_id)
            .or_default()
            .push(entry);
    }

    /// Phase 6 step B: drop every AABB whose `building_id.landblock_id`
    /// matches the argument. Used when a landblock unloads — the next
    /// load will repopulate. Returns the number of removed entries
    /// for diagnostic logging.
    pub fn clear_building_aabbs_for_landblock(&mut self, landblock_id: u32) -> usize {
        let mut removed = 0usize;
        Arc::make_mut(&mut self.building_aabb_index).retain(|_cell, entries| {
            let before = entries.len();
            entries.retain(|e| e.building_id.landblock_id != landblock_id);
            removed += before - entries.len();
            !entries.is_empty()
        });
        // Phase 6 step E follow-up: drop the matching origin entries so
        // a subsequent re-bake of the same landblock starts from a clean
        // map. Doors registered from the prior load become orphans (no
        // origin lookup), which is the right semantics — they would
        // re-register on the next ObjectCreate.
        Arc::make_mut(&mut self.building_origins)
            .retain(|building_id, _| building_id.landblock_id != landblock_id);
        // Workstream C (3D camera collision, 2026-05-11): drop matching
        // per-building-interior triangles so the next load starts from
        // a clean index. Building physics share the AABB lifetime
        // (both are populated by the same `populateBuildingAabbsFor-
        // Landblock` pass), so they get torn down together.
        Arc::make_mut(&mut self.building_physics_index)
            .remove(&(landblock_id & 0xFFFF_0000));
        // Collision F1: the building portal lists share the building
        // lifetime (same LandBlockInfo pass).
        self.clear_landblock_building_portals(landblock_id);
        // landdefs-terrain-2: so does the outdoor restriction table.
        self.set_landblock_restrictions(landblock_id, &[]);
        removed
    }

    /// OpenAC comparison 2026-10-04 (collision F1): register a landblock's
    /// building portals — what retail's `CLandBlock::init_buildings`
    /// (acclient.c:352114) does when it builds a `CBuildingObj` per
    /// `LandBlockInfo` building and adds it to a landcell. Replaces any
    /// previous list for the landblock and marks its buildings known
    /// ([`Self::building_portals_resident`]), even when it has none.
    ///
    /// Each entry is one `BuildInfo`: its frame origin (landblock-local, as
    /// stored in the DAT) and its portals as `(other_cell_id,
    /// other_portal_id)` raw `u16`s (`CBldPortal::UnPack` :362517).
    ///   * Owning landcell: `LandDefs::adjust_to_outside(lb, origin)` then
    ///     `CLandBlock::get_landcell` on THIS landblock (:352169-352170), i.e.
    ///     the in-block cell `floor(x/24)·8 + floor(y/24) + 1`. A building
    ///     whose origin lies outside the landblock has no landcell here and
    ///     is dropped, as retail deletes it (:352180).
    ///   * EnvCell id: `block_mask | other_cell_id` (:362520).
    ///   * `other_portal_id` is read as a signed short (:362523); a negative
    ///     id never transits (`check_building_transit`'s `portal_id >= 0`,
    ///     :348123), so such portals are not stored.
    pub fn set_landblock_building_portals(
        &mut self,
        landblock_id: u32,
        buildings: &[(Vector3, Vec<(u16, u16)>)],
    ) {
        self.clear_landblock_building_portals(landblock_id);
        let lb_high = landblock_id & 0xFFFF_0000;
        let table = Arc::make_mut(&mut self.building_transit_cells);
        // `CSortCell::add_building` (acclient.c:356074-356078) is
        // `if (!this->building) this->building = _object;` — a landcell holds
        // ONE building, the first `init_buildings` adds in LandBlockInfo
        // order. A building with no portals still claims its cell
        // (`makeBuilding` builds it with `num_portals = 0`, :719153-719215).
        let mut claimed: HashSet<u32> = HashSet::new();
        for (origin, portals) in buildings {
            // `LandDefs::adjust_to_outside`'s near-zero pre-snap (ACE
            // LandDefs.cs:131-134, the same constant the bridge uses).
            let snap = |c: f32| if c.abs() < 0.0002 { 0.0 } else { c };
            let cx = (snap(origin.x) / CELL_SIZE).floor();
            let cy = (snap(origin.y) / CELL_SIZE).floor();
            if !(0.0..8.0).contains(&cx) || !(0.0..8.0).contains(&cy) {
                continue;
            }
            let landcell = lb_high | ((cx as u32) * 8 + (cy as u32) + 1);
            if !claimed.insert(landcell) {
                continue; // a later building on an already-claimed landcell
            }
            for &(other_cell, other_portal) in portals {
                if (other_portal as i16) < 0 {
                    continue;
                }
                let env = lb_high | u32::from(other_cell);
                let cells = table.entry(landcell).or_default();
                if !cells.contains(&env) {
                    cells.push(env);
                }
            }
        }
        Arc::make_mut(&mut self.building_portal_landblocks).insert(lb_high);
        self.bump_collision_rev();
    }

    /// Drop a landblock's building portal lists (and its "known" mark).
    pub fn clear_landblock_building_portals(&mut self, landblock_id: u32) {
        let lb_high = landblock_id & 0xFFFF_0000;
        if !self.building_portal_landblocks.contains(&lb_high) {
            return;
        }
        Arc::make_mut(&mut self.building_transit_cells)
            .retain(|cell, _| (*cell & 0xFFFF_0000) != lb_high);
        Arc::make_mut(&mut self.building_portal_landblocks).remove(&lb_high);
        self.bump_collision_rev();
    }

    /// The EnvCells behind the building portals of the building registered
    /// on outdoor landcell `cell_id` (empty when it has no building).
    pub fn building_transit_cells(&self, cell_id: u32) -> &[u32] {
        self.building_transit_cells
            .get(&cell_id)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    /// Has `cell_id`'s landblock had its building portals registered?
    pub fn building_portals_resident(&self, cell_id: u32) -> bool {
        self.building_portal_landblocks
            .contains(&(cell_id & 0xFFFF_0000))
    }

    /// landdefs-terrain-2: record an EnvCell's `restriction_obj` (0 = none,
    /// which removes any earlier entry).
    pub fn insert_cell_restriction(&mut self, cell_id: u32, restriction_obj: u32) {
        let lb_high = cell_id & 0xFFFF_0000;
        let table = Arc::make_mut(&mut self.cell_restrictions);
        if restriction_obj == 0 {
            let Some(cells) = table.get_mut(&lb_high) else {
                return;
            };
            if cells.remove(&cell_id).is_none() {
                return;
            }
            if cells.is_empty() {
                table.remove(&lb_high);
            }
        } else {
            table.entry(lb_high).or_default().insert(cell_id, restriction_obj);
        }
        self.bump_collision_rev();
    }

    /// landdefs-terrain-2: replace a landblock's outdoor restriction table
    /// (`CLandBlockInfo::restriction_table`, landcell id → house guid).
    /// Retail only looks the table up for the landblock's own 64 landcells
    /// (`CLandBlock::init_static_objs`, acclient.c:352870-352880), so other
    /// keys and zero guids are dropped. An empty table clears the landblock.
    pub fn set_landblock_restrictions(&mut self, landblock_id: u32, table: &[(u32, u32)]) {
        let lb_high = landblock_id & 0xFFFF_0000;
        let cells: HashMap<u32, u32> = table
            .iter()
            .copied()
            .filter(|&(cell, guid)| {
                let low = cell & 0xFFFF;
                guid != 0 && cell & 0xFFFF_0000 == lb_high && (1..=64).contains(&low)
            })
            .collect();
        let restrictions = Arc::make_mut(&mut self.landcell_restrictions);
        if cells.is_empty() {
            if restrictions.remove(&lb_high).is_none() {
                return;
            }
        } else {
            restrictions.insert(lb_high, cells);
        }
        self.bump_collision_rev();
    }

    /// landdefs-terrain-2: `CObjCell::restriction_obj` for `cell_id`, the
    /// house object the cell is restricted to (0 = unrestricted). EnvCells
    /// read their own field; landcells read the LandBlockInfo table.
    pub fn cell_restriction(&self, cell_id: u32) -> u32 {
        let table = if cell_id & 0xFFFF >= 0x100 {
            &self.cell_restrictions
        } else {
            &self.landcell_restrictions
        };
        table
            .get(&(cell_id & 0xFFFF_0000))
            .and_then(|cells| cells.get(&cell_id))
            .copied()
            .unwrap_or(0)
    }

    /// landdefs-terrain-2: the distinct house guids that cells in
    /// `cell_id`'s landblock and its eight neighbours are restricted to,
    /// sorted. A transition never reaches past the neighbouring landblocks,
    /// so this covers every restricted cell it can touch.
    pub fn restriction_guids_near(&self, cell_id: u32) -> Vec<u32> {
        let mut out = Vec::new();
        if self.cell_restrictions.is_empty() && self.landcell_restrictions.is_empty() {
            return out;
        }
        let bx = (cell_id >> 24) as i32;
        let by = ((cell_id >> 16) & 0xFF) as i32;
        for dx in -1..=1 {
            for dy in -1..=1 {
                let (x, y) = (bx + dx, by + dy);
                if !(0..=0xFF).contains(&x) || !(0..=0xFF).contains(&y) {
                    continue;
                }
                let lb_high = ((x as u32) << 24) | ((y as u32) << 16);
                for table in [&self.cell_restrictions, &self.landcell_restrictions] {
                    if let Some(cells) = table.get(&lb_high) {
                        out.extend(cells.values().copied());
                    }
                }
            }
        }
        out.sort_unstable();
        out.dedup();
        out
    }

    pub fn building_aabb_count(&self) -> usize {
        self.building_aabb_index
            .values()
            .map(|v| v.len())
            .sum()
    }

    pub fn building_aabbs_for_cell(&self, cell_id: u32) -> &[BuildingAabbEntry] {
        self.building_aabb_index
            .get(&cell_id)
            .map(|v| v.as_slice())
            .unwrap_or(&[])
    }

    /// Phase 6 step B: collect the AABBs candidate for a swept-sphere
    /// query starting at `pose`. Includes the pose's containing cell
    /// plus the eight adjacent outdoor cells (so a delta crossing a
    /// 24 m cell boundary still sees walls in the next cell over).
    /// Indoor poses currently only check the containing cell — the
    /// per-cell EnvCell graph in Phase D will widen this to portal
    /// neighbours. Returns AABBs by value to dodge the per-cell
    /// borrow.
    /// Rust review 2026-08-03 (F10) helper: map a possibly-out-of-range in-block
    /// cell index onto `(cell_index, landblock_index)`, crossing the landblock
    /// boundary when it runs off either end. Cells are 0..=7 within a block, and
    /// a block is 8 cells wide, so `-1` is cell 7 of the previous block and `8`
    /// is cell 0 of the next.
    ///
    /// Only ever called with `base + {-1, 0, 1}` where `base ∈ 0..=7`, so the
    /// index can overshoot by at most one cell in either direction.
    #[inline]
    fn rebase_cell(cell: i32, landblock: i32) -> (i32, i32) {
        match cell {
            -1 => (7, landblock - 1),
            8 => (0, landblock + 1),
            v => (v, landblock),
        }
    }

    pub fn building_aabbs_near_pose(&self, pose: &WorldPosition) -> Vec<BuildingAabbEntry> {
        let mut out: Vec<BuildingAabbEntry> = Vec::new();
        let lb_high = pose.landblock_id.0 & 0xFFFF_0000;
        let low = pose.landblock_id.0 & 0xFFFF;
        // Phase 6 step E: filter inactive entries (open doors) so they
        // drop out of the swept-sphere clamp without rebuilding the
        // index. Closed-door re-activation flips the flag back and the
        // entry returns to the candidate set.
        let push_active = |out: &mut Vec<BuildingAabbEntry>, entries: &[BuildingAabbEntry]| {
            out.extend(entries.iter().copied().filter(|e| e.active));
        };
        if low >= 0x0100 {
            if let Some(entries) = self.building_aabb_index.get(&pose.landblock_id.0) {
                push_active(&mut out, entries);
            }
            return out;
        }
        let cell_idx = (low as i32) - 1;
        if !(0..64).contains(&cell_idx) {
            if let Some(entries) = self.building_aabb_index.get(&pose.landblock_id.0) {
                push_active(&mut out, entries);
            }
            return out;
        }
        let cx = cell_idx >> 3;
        let cy = cell_idx & 0x7;
        // Rust review 2026-08-03 (F10): an out-of-range neighbour cell used to be
        // `continue`d, clipping the 3x3 ring at the 192 m landblock edge. Entries
        // are bucketed by AABB CENTRE (`insert_building_aabb`), so a building part
        // whose centre sits in cell (7, y) of the landblock to our west was
        // invisible to a player standing in cell (0, y) of this one — 24 m away,
        // well inside the AABB's reach. Result: walk-through-wall on any building
        // near a landblock seam.
        //
        // Now the index is rebased onto the adjacent landblock instead of dropped.
        // This does NOT re-introduce the "loading virus" that the outdoor-static
        // bake documents (see `bake_outdoor_static_overlap_for_landblock`): that
        // one is a WRITE path which had to avoid registering into a non-resident
        // landblock. This is a pure READ of an already-populated map keyed by full
        // cell id, so a non-resident neighbour simply misses and costs one hash
        // lookup. No load is triggered.
        let lb_x = ((lb_high >> 24) & 0xFF) as i32;
        let lb_y = ((lb_high >> 16) & 0xFF) as i32;
        for dx in -1i32..=1 {
            for dy in -1i32..=1 {
                // Rebase an over/underflowing cell index onto the neighbouring
                // landblock: cell -1 is cell 7 of the block below, cell 8 is cell 0
                // of the block above.
                let (nx, nb_x) = Self::rebase_cell(cx + dx, lb_x);
                let (ny, nb_y) = Self::rebase_cell(cy + dy, lb_y);
                // Edge of the world: no landblock beyond 0x00 / 0xFF.
                if !(0..=0xFF).contains(&nb_x) || !(0..=0xFF).contains(&nb_y) {
                    continue;
                }
                let neighbour_cell = ((nx << 3) | ny) as u32 + 1;
                let key = ((nb_x as u32) << 24) | ((nb_y as u32) << 16) | neighbour_cell;
                if let Some(entries) = self.building_aabb_index.get(&key) {
                    push_active(&mut out, entries);
                }
            }
        }
        out
    }

    /// Phase 6 step E: bind a door's full GUID to the building part it
    /// occupies, so a future `WorldEvent::DoorStateChanged` can flip
    /// the matching AABB entry's `active` flag without re-scanning the
    /// whole index. The wasm bundle calls this once per door
    /// `ObjectCreate` after matching the door's setup_id against the
    /// containing building's part list.
    pub fn register_door_part(&mut self, door_guid: u64, building_id: BuildingId, part_index: u8) {
        self.door_part_index
            .insert(door_guid, (building_id, part_index));
    }

    /// Phase 6 step E: lookup the `(BuildingId, part_index)` registered
    /// for a door GUID. Returns `None` if the door wasn't seen during
    /// the building-AABB load or if the GUID isn't a door at all.
    pub fn door_part_for_guid(&self, door_guid: u64) -> Option<(BuildingId, u8)> {
        self.door_part_index.get(&door_guid).copied()
    }

    /// Phase 6 step E: count of registered door GUIDs. Diagnostic only.
    pub fn door_part_index_len(&self) -> usize {
        self.door_part_index.len()
    }

    /// PR-RR 2026-05-23: register an open door's world-space exclusion
    /// AABB. Cell-mesh sweeps skip triangles whose centroid sits
    /// inside any registered exclusion AABB, so open doors become
    /// physically walkable without per-poly bake-time tagging. Keyed
    /// by door GUID so the open→closed transition removes the matching
    /// entry. See module doc on
    /// `clamp_delta_against_cell_walls_with_exclusions` for the
    /// follow-on proper-fix scope.
    pub fn add_open_door_exclusion(&mut self, door_guid: u32, aabb: Aabb) {
        self.open_door_exclusion_aabbs.insert(door_guid, aabb);
    }

    /// PR-RR 2026-05-23: clear an open door's exclusion entry (called
    /// on close). Returns `true` if an entry was actually removed.
    pub fn remove_open_door_exclusion(&mut self, door_guid: u32) -> bool {
        self.open_door_exclusion_aabbs.remove(&door_guid).is_some()
    }

    /// PR-RR 2026-05-23: open-door exclusion AABBs that overlap the
    /// pose's landblock (broad pre-filter — the centroid-in-AABB
    /// check in the sweep is the narrow phase). Returns owned `Vec`
    /// to dodge the borrow on `self.scene`.
    pub fn open_door_exclusion_aabbs_near(&self, pose: &WorldPosition) -> Vec<Aabb> {
        if self.open_door_exclusion_aabbs.is_empty() {
            return Vec::new();
        }
        let global = pose.global_coords();
        // Broad-phase: any AABB whose XY range is within ~10 m of the
        // pose. Player capsule + max door extent fits comfortably.
        const PREFILTER_M: f32 = 10.0;
        self.open_door_exclusion_aabbs
            .values()
            .filter(|aabb| {
                global.x >= aabb.min.x - PREFILTER_M
                    && global.x <= aabb.max.x + PREFILTER_M
                    && global.y >= aabb.min.y - PREFILTER_M
                    && global.y <= aabb.max.y + PREFILTER_M
            })
            .copied()
            .collect()
    }

    /// PR-RR 2026-05-23: count of registered open-door exclusions.
    /// Diagnostic only.
    pub fn open_door_exclusion_len(&self) -> usize {
        self.open_door_exclusion_aabbs.len()
    }

    /// Phase 6 step E follow-up (2026-05-09): record a building's
    /// world-space xy origin under its `BuildingId`, so a later
    /// `(BuildingId, part_index)` match can be projected back into the
    /// JS-side `buildingMap` keying scheme without a parallel scan. The
    /// value is the placement frame's origin in *global* world coords
    /// (already shifted by the landblock origin), not the part's AABB
    /// centre — that distinction matters because the JS-side
    /// `buildingKey` encodes the placement origin verbatim from
    /// `LandblockInfo.buildings[i].frame.origin`. Idempotent: repeated
    /// calls with the same `BuildingId` overwrite (the underlying
    /// `BuildInfo` is immutable per landblock load, so the value is
    /// stable across calls).
    pub fn register_building_origin(
        &mut self,
        building_id: BuildingId,
        world_x: f32,
        world_y: f32,
    ) {
        Arc::make_mut(&mut self.building_origins)
            .insert(building_id, (world_x, world_y));
    }

    /// Phase 6 step E follow-up: lookup a building placement's
    /// world-space xy origin by `BuildingId`. Returns `None` for
    /// unregistered placements (a door whose ObjectCreate raced
    /// `populateBuildingAabbsForLandblock`, an admin-spawned dynamic
    /// dungeon, etc.).
    pub fn building_origin(&self, building_id: BuildingId) -> Option<(f32, f32)> {
        self.building_origins.get(&building_id).copied()
    }

    /// Phase 6 step E: toggle the `active` flag on every AABB entry
    /// matching `(building_id, part_index)`. Open doors set
    /// `active = false`; closed doors set `active = true`. Returns the
    /// number of entries flipped (typically 1 for a door part, but
    /// >1 if the part straddles multiple cells and was bucketed into
    /// each cell during load — all of those toggle in lockstep).
    pub fn set_door_aabb_active(
        &mut self,
        building_id: BuildingId,
        part_index: u8,
        active: bool,
    ) -> usize {
        let mut flipped = 0usize;
        for entries in Arc::make_mut(&mut self.building_aabb_index).values_mut() {
            for entry in entries.iter_mut() {
                if entry.building_id == building_id && entry.part_index == part_index {
                    entry.active = active;
                    flipped += 1;
                }
            }
        }
        flipped
    }

    /// Phase 6 step D: register a directed portal edge `from → to` in
    /// the cell graph. EnvCell `CellPortal` records are bidirectional
    /// in retail (a portal between cell A and cell B has matching
    /// records on both sides), so the JS-side population path queues
    /// both directions. The graph itself is directed so test fixtures
    /// can synthesize asymmetric topologies if needed.
    ///
    /// PORTAL-GRAPH-SPLIT (2026-08-11): a call here asserts a REAL
    /// `CellPortal` record — a doorway you can walk through — so the
    /// edge lands in BOTH [`Self::cell_adjacency`] (physics/camera) and
    /// `cell_portal_graph` (render). Feed `visible_cells[]` PVS entries
    /// through [`Self::insert_cell_visible_edge`] instead; those are
    /// render-only and must never reach adjacency.
    pub fn insert_cell_portal(&mut self, from: u32, to: u32) {
        self.bump_collision_rev();
        push_cell_edge(&mut self.cell_portal_graph, from, to);
        push_cell_edge(&mut self.cell_adjacency, from, to);
    }

    /// PORTAL-GRAPH-SPLIT (2026-08-11, batch-D C2): register a directed
    /// VISIBILITY-ONLY edge `from → to` — one `EnvCell.visible_cells[]`
    /// entry, the DAT-baked PVS closure Turbine's level-build tools
    /// authored. Lands in `cell_portal_graph` (so `render_set(cell, 1)`
    /// still returns the full PVS, matching the `pvs-visibility-snapshot`
    /// oracle the 2026-05-25 fix was written against) and NOT in
    /// [`Self::cell_adjacency`].
    ///
    /// Deduped against whatever is already there, so a cell listed in
    /// BOTH `portals[]` and `visible_cells[]` — the common case, a real
    /// doorway is obviously visible — stays a single union edge and
    /// keeps its adjacency membership from the `insert_cell_portal`
    /// call. Order-independent: this never removes an adjacency edge.
    ///
    /// This is the ONE site [`USE_PORTAL_GRAPH_SPLIT`] gates — with the
    /// const off the PVS feed lands in adjacency too and the two graphs
    /// become identical again, i.e. the exact pre-split behaviour.
    pub fn insert_cell_visible_edge(&mut self, from: u32, to: u32) {
        self.bump_collision_rev();
        push_cell_edge(&mut self.cell_portal_graph, from, to);
        if !USE_PORTAL_GRAPH_SPLIT {
            push_cell_edge(&mut self.cell_adjacency, from, to);
        }
    }

    /// Phase 6 step D: register a world-space AABB for an indoor cell.
    /// JS computes the AABB from the cell's environment-mesh bounding
    /// box translated by the cell origin (and rotated by the cell
    /// orientation, then 8-corner-bounded — same `Aabb::transform_by`
    /// trick Phase B uses for buildings). Outdoor cells are not
    /// stored here — `current_cell` derives them from the 8x8 grid.
    pub fn insert_cell_aabb(&mut self, cell_id: u32, aabb: Aabb) {
        self.bump_collision_rev();
        Arc::make_mut(&mut self.cell_aabbs).insert(cell_id, aabb);
    }

    /// 2026-06-04 (Phase 4 ambient-sound gate): register the SeenOutside
    /// bit for an indoor cell. JS-side `fetchEnvCellsInLandblock` reads
    /// `envcell.flags & ENVCELL_FLAG_SEEN_OUTSIDE` (env_cell.rs:32) and
    /// pushes the boolean alongside the cell AABB; the recv-loop drain
    /// installs it here. Mirrors `insert_cell_aabb` exactly.
    pub fn insert_cell_seen_outside(&mut self, cell_id: u32, v: bool) {
        // The wasm cell-scene snapshot keys its cached cell geometry
        // (aabbs / seen-outside / portal polygons) on `collision_cache_key`,
        // so every mutation of those tables must bump — not only the ones the
        // faithful bridge reads.
        self.bump_collision_rev();
        Arc::make_mut(&mut self.cell_seen_outside).insert(cell_id, v);
    }

    /// Phase 6 step D: drop every portal edge and AABB whose endpoint
    /// shares the given landblock high word. Used when a landblock
    /// unloads — the next entry will repopulate via the lazy
    /// fetchEnvCellsInLandblock path. Returns `(edges_removed,
    /// aabbs_removed)` for diagnostic logging. `landblock_id` is
    /// expected to be the full landblock high word
    /// (e.g. `0xA9B40000`) — the comparison masks the low 16 bits.
    pub fn clear_cells_for_landblock(&mut self, landblock_id: u32) -> (usize, usize) {
        self.bump_collision_rev();
        let lb_high = landblock_id & 0xFFFF_0000;
        let mut edges_removed = 0usize;
        Arc::make_mut(&mut self.cell_portal_graph).retain(|from, edges| {
            if (*from & 0xFFFF_0000) == lb_high {
                edges_removed += edges.len();
                return false;
            }
            let before = edges.len();
            edges.retain(|to| (*to & 0xFFFF_0000) != lb_high);
            edges_removed += before - edges.len();
            !edges.is_empty()
        });
        // PORTAL-GRAPH-SPLIT (2026-08-11): adjacency is a SUBSET of the
        // union graph and shares its lifetime exactly — same retain, and
        // its removals do NOT roll into `edges_removed` (that counter is
        // the union's, and double-counting would break the drain log).
        Arc::make_mut(&mut self.cell_adjacency).retain(|from, edges| {
            if (*from & 0xFFFF_0000) == lb_high {
                return false;
            }
            edges.retain(|to| (*to & 0xFFFF_0000) != lb_high);
            !edges.is_empty()
        });
        let aabbs_before = self.cell_aabbs.len();
        Arc::make_mut(&mut self.cell_aabbs)
            .retain(|cell_id, _| (*cell_id & 0xFFFF_0000) != lb_high);
        let aabbs_removed = aabbs_before - self.cell_aabbs.len();
        // 2026-06-04 (Phase 4 ambient-sound gate): keep
        // `cell_seen_outside` sympathetic with `cell_aabbs` — same
        // EnvCell lifetime, same landblock-high retain. Count rolls
        // into `aabbs_removed` (per-cell flag counts aren't load-bearing).
        Arc::make_mut(&mut self.cell_seen_outside)
            .retain(|cell_id, _| (*cell_id & 0xFFFF_0000) != lb_high);
        // landdefs-terrain-2: EnvCell restriction ids share the EnvCell
        // lifetime.
        if self.cell_restrictions.contains_key(&lb_high) {
            Arc::make_mut(&mut self.cell_restrictions).remove(&lb_high);
        }
        // 2026-05-10 indoor collision: keep `cell_physics_index`
        // sympathetic with `cell_aabbs` — when a landblock unloads,
        // its triangles go too. Counts roll into `aabbs_removed` so
        // the diagnostic log doesn't drift; per-cell triangle counts
        // aren't load-bearing and a future commit can split them
        // out if a gauge is needed.
        Arc::make_mut(&mut self.cell_physics_index)
            .retain(|cell_id, _| (*cell_id & 0xFFFF_0000) != lb_high);
        // BSP collision (PASS 1): same lifetime as cell_physics_index.
        Arc::make_mut(&mut self.cell_physics_bsp)
            .retain(|cell_id, _| (*cell_id & 0xFFFF_0000) != lb_high);
        // Phase C: per-cell static physics BSPs share the cell lifetime (continent-isolated).
        let lb_key = continent_landblock_key(landblock_id);
        Arc::make_mut(&mut self.cell_static_physics_bsp)
            .retain(|cell_id, _| continent_landblock_key(*cell_id) != lb_key);
        let matching_dyn_guids: Vec<u32> = self
            .dynamic_building_bsps
            .iter()
            .filter_map(|(&guid, (lb, _, _))| (*lb == lb_key).then_some(guid))
            .collect();
        if !matching_dyn_guids.is_empty() {
            let dyn_map = Arc::make_mut(&mut self.dynamic_building_bsps);
            let bldg_bsps = Arc::make_mut(&mut self.building_bsps);
            let cell_statics = Arc::make_mut(&mut self.cell_static_physics_bsp);
            let statics = Arc::make_mut(&mut self.statics_physics_bsp);
            for guid in matching_dyn_guids {
                if let Some((_, bsp, cell_ids)) = dyn_map.remove(&guid) {
                    let ptr_key = Arc::as_ptr(&bsp) as usize;
                    bldg_bsps.remove(&ptr_key);
                    if let Some(list) = statics.get_mut(&lb_key) {
                        list.retain(|item| !Arc::ptr_eq(item, &bsp));
                        if list.is_empty() {
                            statics.remove(&lb_key);
                        }
                    }
                    for cell_id in cell_ids {
                        if let Some(list) = cell_statics.get_mut(&cell_id) {
                            list.retain(|item| !Arc::ptr_eq(item, &bsp));
                            if list.is_empty() {
                                cell_statics.remove(&cell_id);
                            }
                        }
                    }
                }
            }
            self.prune_building_bsps();
        }
        // COL-27 (2026-07-28): the envcell-static SOURCE list is keyed by
        // landblock and shares that exact lifetime — drop it with the cells so
        // a re-entry rebuilds it from the fresh EnvCell load.
        Arc::make_mut(&mut self.envcell_statics_source).remove(&lb_high);
        // Terrain→EnvCell entry: cell-membership trees share the
        // EnvCell lifetime like the physics BSP.
        Arc::make_mut(&mut self.cell_membership)
            .retain(|cell_id, _| (*cell_id & 0xFFFF_0000) != lb_high);
        // Phase 5 PView port: same lifetime as cell_aabbs.
        Arc::make_mut(&mut self.cell_portal_polygons)
            .retain(|cell_id, _| (*cell_id & 0xFFFF_0000) != lb_high);
        (edges_removed, aabbs_removed)
    }

    /// Phase 5 PView port (2026-05-25): register a portal polygon for an
    /// EnvCell. Called by the wasm bundle's `fetchEnvCellsInLandblock`
    /// alongside `insert_cell_portal`. Vertices are world-space (already
    /// transformed through the EnvCell's `position` frame). Multiple
    /// portals per cell accumulate as separate entries.
    pub fn insert_cell_portal_polygon(
        &mut self,
        cell_id: u32,
        polygon: CellPortalPolygon,
    ) {
        // See `insert_cell_seen_outside`: the wasm cell-scene snapshot keys on
        // the collision rev.
        self.bump_collision_rev();
        Arc::make_mut(&mut self.cell_portal_polygons)
            .entry(cell_id)
            .or_default()
            .push(polygon);
    }

    /// Phase 5 PView port: portals registered for a cell (or `&[]` if
    /// the cell isn't loaded or has no portals).
    pub fn cell_portal_polygons_for(&self, cell_id: u32) -> &[CellPortalPolygon] {
        self.cell_portal_polygons
            .get(&cell_id)
            .map(|v| v.as_slice())
            .unwrap_or(&[])
    }

    /// Phase 5 PView port: total registered portal-polygon count
    /// across all loaded EnvCells. Diagnostic only.
    pub fn cell_portal_polygon_count(&self) -> usize {
        self.cell_portal_polygons.values().map(|v| v.len()).sum()
    }

    /// Iterate (cell_id, &portals) pairs. Used by
    /// `publish_cell_scene_snapshot` to flat-encode portal polygons
    /// into the SessionHandle's snapshot for `getRenderSetWithPView`.
    pub fn cell_portal_polygons_iter(
        &self,
    ) -> impl Iterator<Item = (u32, &[CellPortalPolygon])> + '_ {
        self.cell_portal_polygons
            .iter()
            .map(|(&id, polys)| (id, polys.as_slice()))
    }

    /// Phase 6 step D: count cells in the portal graph (any cell with
    /// at least one outbound edge). Diagnostic only — used by the
    /// recv-loop drain to log progress.
    pub fn cell_portal_graph_len(&self) -> usize {
        self.cell_portal_graph.len()
    }

    /// PORTAL-GRAPH-SPLIT (2026-08-11): count cells with at least one
    /// outbound WALKABLE edge. Always `<=` [`Self::cell_portal_graph_len`];
    /// the gap between the two is how much pure visibility the union
    /// carries. Diagnostic only.
    pub fn cell_adjacency_len(&self) -> usize {
        self.cell_adjacency.len()
    }

    /// Phase 6 step D: count cells with cached world AABBs.
    /// Diagnostic only.
    pub fn cell_aabb_count(&self) -> usize {
        self.cell_aabbs.len()
    }

    /// Phase 6 follow-on (academy rubberband, 2026-05-10): read access
    /// to the world-space AABB cached for `cell_id`. Returned `None`
    /// when the cell hasn't been baked yet (lazy `fetchEnvCellsInLand-
    /// block` path) or `cell_id` is outdoor (outdoor containment is
    /// derived from the 8x8 grid in `current_cell`, not from this map).
    /// The integrator's indoor branch uses this to clamp the player's
    /// lateral motion to the cell interior + floor-snap Z to the
    /// cell's bottom — same data Phase 6D's `current_cell` already
    /// reads to disambiguate Z-stacked floors.
    pub fn cell_aabb(&self, cell_id: u32) -> Option<Aabb> {
        self.cell_aabbs.get(&cell_id).copied()
    }

    /// 2026-06-04 (Phase 4 ambient-sound gate): read the SeenOutside bit
    /// for `cell_id`. Returns `false` for the no-cell / outdoor / not-yet-
    /// baked case (key absent) — correct because outdoor cells already
    /// short-circuit the indoor ambient gate, so this only matters when
    /// the pose is indoors. Retail feeds outdoor ambient into a cell when
    /// (outdoor-cell OR seen_outside) — acclient.c:146721/146746. Mirrors
    /// `cell_aabb` (read access to the parallel `cell_seen_outside` map).
    pub fn cell_seen_outside(&self, cell_id: u32) -> bool {
        self.cell_seen_outside.get(&cell_id).copied().unwrap_or(false)
    }

    /// streaming-residency-1 (2026-10-13): the SeenOutside bit WITHOUT the
    /// `unwrap_or(false)` fold — `None` when the cell's EnvCell record has
    /// not been loaded (key absent; outdoor cells are never keyed). The
    /// ACE-parity visibility prune (`state::liveness`, `?aceObjMaint=on`)
    /// needs the distinction: an unloaded bit read as "sealed" would prune
    /// objects ACE is still sending.
    pub fn cell_seen_outside_opt(&self, cell_id: u32) -> Option<bool> {
        self.cell_seen_outside.get(&cell_id).copied()
    }

    /// Iterate every (cell_id, world-space AABB) pair currently loaded.
    /// Phase 4 PView port (2026-05-25): used to snapshot the
    /// frustum-cullable set into `CellSceneSnapshot.cell_aabbs` per
    /// TickMovement.
    pub fn cell_aabbs_iter(&self) -> impl Iterator<Item = (u32, Aabb)> + '_ {
        self.cell_aabbs.iter().map(|(&id, &aabb)| (id, aabb))
    }

    /// 2026-05-10 indoor collision: insert a world-space triangle
    /// into the per-cell physics index. Called by the wasm bundle's
    /// `populateCellPhysicsForLandblock` populator after transforming
    /// each `physics_polygon` from cell-local coords through the
    /// EnvCell `position` frame to world coords + triangulating
    /// fan-style for `num_pts > 3`. Stored by full 32-bit cell id
    /// to mirror `cell_aabbs`.
    pub fn insert_cell_triangle(&mut self, cell_id: u32, tri: Triangle) {
        Arc::make_mut(&mut self.cell_physics_index)
            .entry(cell_id)
            .or_insert_with(|| CellPhysicsMesh::new(Vec::new()))
            .push(tri);
    }

    /// S14 (1120-appendix A5): REPLACE a cell's physics triangles wholesale.
    /// `insert_cell_triangle` is append-only, so the historical double
    /// `fetchEnvCellsInLandblock` per cold indoor LB (independent dedup
    /// namespaces upstream) DOUBLED `cell_physics_index` — inflating every
    /// per-tick `scene.clone()`. The drain now hands a cell's complete
    /// fan-triangulated set over in one call; a duplicate bake replaces
    /// byte-identical content instead of appending it (idempotent, matching
    /// every sibling insert — `insert_cell_physics_bsp` et al.).
    pub fn replace_cell_triangles(&mut self, cell_id: u32, tris: Vec<Triangle>) {
        Arc::make_mut(&mut self.cell_physics_index).insert(cell_id, CellPhysicsMesh::new(tris));
    }

    /// 2026-05-10 indoor collision: read access to the world-space
    /// physics triangles for `cell_id`. Returned slice may be empty
    /// when the cell hasn't been baked yet, or when the cell exists
    /// in the scene but its EnvCell carried no `physics_polygons`
    /// (rare — usually the EnvCell parser drops a few cells where
    /// the BSP is unparseable, and the integrator falls back to the
    /// cell-AABB clamp).
    pub fn cell_triangles(&self, cell_id: u32) -> &[Triangle] {
        self.cell_physics_index
            .get(&cell_id)
            .map(|mesh| mesh.triangles.as_slice())
            .unwrap_or(&[])
    }

    /// 2026-05-10 indoor collision: count of cells with at least one
    /// indexed triangle. Diagnostic only — the wasm bundle's drain
    /// log uses this to confirm the populator wired up.
    pub fn cell_physics_count(&self) -> usize {
        self.cell_physics_index.len()
    }

    /// BSP collision (PASS 1, 2026-06-02): register the physics BSP
    /// tree + resolved polygons + cell frame for `cell_id`. Called by
    /// the wasm bundle's `fetchEnvCellsInLandblock` collision walk
    /// alongside `insert_cell_triangle` — the BSP path REUSES the
    /// already-parsed tree (it does not re-parse) and keeps it
    /// cell-local. Idempotent overwrite per cell (a re-bake after LRU
    /// eviction replaces).
    pub fn insert_cell_physics_bsp(&mut self, cell_id: u32, bsp: CellPhysicsBsp) {
        self.bump_collision_rev();
        Arc::make_mut(&mut self.cell_physics_bsp).insert(cell_id, Arc::new(bsp));
    }

    /// BSP collision (PASS 1): read access to the physics BSP for
    /// `cell_id` (or `None` if not registered / not yet baked).
    /// PERF (2026-07-23): returns the `Arc` so `'static` consumers can
    /// `.cloned()` an O(1) shared handle instead of deep-copying the tree.
    pub fn cell_physics_bsp(&self, cell_id: u32) -> Option<&Arc<CellPhysicsBsp>> {
        self.cell_physics_bsp.get(&cell_id)
    }

    /// BSP collision (PASS 1): count of cells with a registered physics
    /// BSP. Diagnostic only.
    pub fn cell_physics_bsp_count(&self) -> usize {
        self.cell_physics_bsp.len()
    }

    /// Phase C (2026-06-28): append one resident static's physics BSP for
    /// `cell_id`. Append-only (a cell holds many statics); the per-landblock
    /// clear on unload keeps it bounded. Mirrors `insert_static_physics_bsp`
    /// (the outdoor twin) but keyed by full cell id.
    pub fn insert_cell_static_physics_bsp(&mut self, cell_id: u32, bsp: CellPhysicsBsp) {
        self.bump_collision_rev();
        let bsp = Arc::new(bsp);
        // COL-27 (2026-07-28): record the ENVCELL source so the indoor overlap
        // bake can rebuild this landblock's registrations idempotently. Outdoor
        // cell ids (low word `1..=64`) already have their own source of truth in
        // `statics_physics_bsp` and are rebuilt by the WS7 outdoor bake, so they
        // are deliberately NOT recorded here.
        if is_envcell_id(cell_id) {
            Arc::make_mut(&mut self.envcell_statics_source)
                .entry(cell_id & 0xFFFF_0000)
                .or_default()
                .push((cell_id, bsp.clone()));
        }
        Arc::make_mut(&mut self.cell_static_physics_bsp)
            .entry(cell_id)
            .or_default()
            .push(bsp);
    }

    /// COL-27 (2026-07-28) — INDOOR twin of
    /// [`Self::bake_outdoor_static_overlap_for_landblock`]: register every
    /// ENVCELL static of `landblock_high` into every OTHER envcell of the SAME
    /// landblock whose world AABB its own world AABB overlaps.
    ///
    /// WHY (the bug this fixes, live-reproduced in Holtburg Meeting Hall
    /// `0x0125`): retail does not key a static's collision to the cell it was
    /// authored in. `CPhysicsObj::calc_cross_cells_static` (acclient.c:322405)
    /// computes the static's OWN cell list from its bbox / cylspheres
    /// (`find_bbox_cell_list` / `CObjCell::find_cell_list`) and then
    /// `add_shadows_to_cells` (acclient.c:321978) registers a `CShadowObj` in
    /// EVERY cell it spans — and `CObjCell::find_obj_collisions`
    /// (acclient.c:347142) sweeps `shadow_object_list`, not an owning-cell list.
    /// Our bridge staged each static ONLY under its authoring cell, so any
    /// static whose geometry spills across a cell boundary was invisible to a
    /// mover standing in the neighbour cell: `CEnvCell::find_transit_cells`
    /// (acclient.c:348250) only floods a neighbour once a moving SPHERE
    /// intersects that neighbour's own membership volume, which is far too late
    /// for a 5.8 m overhang.
    ///
    /// The Meeting Hall's grand staircase (Setup `0x02000623` / GfxObj
    /// `0x0100189E`) is authored in EnvCell `0x0125010F` but its ramp starts
    /// 5.8 m NORTH of that cell, inside `0x0125010E` — so the player walked
    /// straight THROUGH the first two thirds of the flight at floor level and
    /// then hard-stopped on the cell boundary. The west/east side stairs
    /// (`0x02000621` / `0x02000622`), whose ramps start flush with their own
    /// cell edge, always worked: same step-up chain, different registration.
    ///
    /// Like its outdoor twin this is INDEX-ONLY — it widens the table
    /// [`super::faithful_bridge::SceneObjCell::find_obj_collisions`] reads and
    /// touches neither the resolver nor the sweep.
    ///
    /// LOADING-VIRUS BOUND: registration targets are restricted to envcells of
    /// THIS landblock that already have a `cell_aabb` resident. Nothing is read
    /// or loaded for another landblock, and every entry written stays keyed
    /// inside `landblock_high` so [`Self::clear_cells_for_landblock`] removes
    /// all of it on unload.
    ///
    /// Idempotent: clears this landblock's INDOOR per-cell static entries and
    /// rebuilds them from [`Self::envcell_statics_source`], so the incremental
    /// EnvCell drain may re-run the bake every tick without double-registering.
    /// `overlap_enabled == false` (`?envcellStaticOverlap=off`) rebuilds the
    /// owning-cell-only table — the pre-fix walk-through repro.
    ///
    /// Returns the number of `(cell, static)` registrations made.
    pub fn bake_envcell_static_overlap_for_landblock(
        &mut self,
        landblock_high: u32,
        overlap_enabled: bool,
    ) -> usize {
        // Unconditional reachability probe (the `sceneryArmEvals` /
        // `terrainPlaneFrameArmEvals` convention) — bumped OUTSIDE the gate.
        self.envcell_static_overlap_arm_evals
            .set(self.envcell_static_overlap_arm_evals.get().wrapping_add(1));
        self.bump_collision_rev();
        let lb_high = landblock_high & 0xFFFF_0000;
        let sources = match self.envcell_statics_source.get(&lb_high) {
            Some(v) if !v.is_empty() => v.clone(),
            _ => return 0,
        };
        // Snapshot this landblock's resident envcell AABBs once (the inner loop
        // is O(statics x cells) and both are per-landblock bounded).
        let cells: Vec<(u32, Aabb)> = self
            .cell_aabbs
            .iter()
            .filter(|(id, _)| (**id & 0xFFFF_0000) == lb_high && is_envcell_id(**id))
            .map(|(&id, &aabb)| (id, aabb))
            .collect();

        // Clear + rebuild this landblock's INDOOR per-cell static entries.
        // Outdoor entries (low word `1..=64`) belong to the WS7 bake and are
        // left alone, exactly as that bake leaves these alone.
        Arc::make_mut(&mut self.cell_static_physics_bsp).retain(|cell_id, _| {
            !((*cell_id & 0xFFFF_0000) == lb_high && is_envcell_id(*cell_id))
        });

        let mut registrations = 0usize;
        let table = Arc::make_mut(&mut self.cell_static_physics_bsp);
        for (home, bsp) in &sources {
            table.entry(*home).or_default().push(bsp.clone());
            registrations += 1;
            if !overlap_enabled {
                continue;
            }
            let aabb = bsp.world_aabb();
            if aabb.is_empty() {
                continue;
            }
            for (cell_id, cell_aabb) in &cells {
                if cell_id == home || cell_aabb.is_empty() {
                    continue;
                }
                if aabbs_overlap(&aabb, cell_aabb) {
                    table.entry(*cell_id).or_default().push(bsp.clone());
                    registrations += 1;
                }
            }
        }
        registrations
    }

    /// COL-27 (2026-07-28): cumulative envcell-static overlap bake site
    /// evaluations. Nonzero ⇒ the bake is on the live dungeon-load path.
    /// Diagnostics only.
    pub fn envcell_static_overlap_arm_eval_count(&self) -> u64 {
        self.envcell_static_overlap_arm_evals.get()
    }

    /// Phase C: the resident static physics BSPs for `cell_id` (or `&[]` when
    /// the cell has none / isn't loaded). Iterated by the faithful driver's
    /// per-cell `find_obj_collisions`.
    pub fn cell_static_physics_bsp(&self, cell_id: u32) -> &[Arc<CellPhysicsBsp>] {
        self.cell_static_physics_bsp
            .get(&cell_id)
            .map(|v| v.as_slice())
            .unwrap_or(&[])
    }

    /// Static physics BSPs registered for `landblock_high`.
    pub fn statics_physics_bsp(&self, landblock_high: u32) -> &[Arc<CellPhysicsBsp>] {
        self.statics_physics_bsp
            .get(&landblock_high)
            .map(|v| v.as_slice())
            .unwrap_or(&[])
    }

    /// Phase C: total registered per-cell static physics-BSP count. Diagnostic.
    pub fn cell_static_physics_bsp_count(&self) -> usize {
        self.cell_static_physics_bsp.values().map(|v| v.len()).sum()
    }

    /// Phase D / WS7 (Option C — the headline off-center-building fix): bake the
    /// per-cell OUTDOOR static/building overlap index for one landblock.
    ///
    /// For every outdoor static/building physics BSP registered under
    /// `landblock_high` in [`Self::statics_physics_bsp`] (keyed by landblock high
    /// word), this computes the static's WORLD AABB ([`CellPhysicsBsp::world_aabb`]),
    /// converts it to GLOBAL land-cell coords (`world / 24`, the same `floor(/24)`
    /// the ring uses at `objcell.rs` `add_all_outside_cells_sphere`), and registers
    /// the static's [`CellPhysicsBsp`] into [`Self::cell_static_physics_bsp`] for
    /// the land cells it overlaps:
    /// - `overlap_enabled == true` (DEFAULT — `?buildingOverlap` on — the fix):
    ///   the `[min..=max]` land-cell rectangle the AABB overlaps (the
    ///   `add_cell_block` rectangle), so an off-center building whose footprint
    ///   overruns into a neighbor cell is testable from THAT neighbor cell.
    /// - `overlap_enabled == false` (`?buildingOverlap=off` — the retail bug
    ///   repro): the HOME cell only (the cell the AABB CENTER falls into, matching
    ///   the `building_aabb_index` "bucket by centre" rule), reproducing retail's
    ///   home-cell-only registration that an off-center building walks through.
    ///
    /// This is the ONLY behavioral deviation from retail and it is INDEX-ONLY: it
    /// widens the per-cell static index that the faithful driver's
    /// [`super::faithful_bridge::SceneObjCell::find_obj_collisions`] reads; the
    /// swept-sphere resolver and `find_obj_collisions` itself are untouched. The
    /// faithful OUTDOOR driver reads statics from `cell_static_physics_bsp` (NOT
    /// `statics_physics_bsp`), so this bake is also what makes outdoor statics
    /// testable on the faithful path at all (the outdoor twin of the Phase C
    /// indoor `insert_cell_static_physics_bsp` feed).
    ///
    /// LOADING-VIRUS BOUND (gmriggs): the bake NEVER reads or triggers a load of
    /// another landblock — the overlap rectangle is clamped to this (resident)
    /// landblock's own 8×8 cell grid and each target cell is additionally gated on
    /// terrain residency ([`Self::terrain_landblock_resident`]). A building's
    /// footprint overruns at most an adjacent cell, so the clamped rectangle stays
    /// tiny. A static straddling a LANDBLOCK boundary is the carried cross-landblock
    /// case (plan §8): home-landblock clamping keeps the index idempotent and
    /// leak-free (every entry is keyed within this landblock, so [`Self::clear_outdoor_static_overlap_for_landblock`]
    /// / [`Self::clear_cells_for_landblock`] remove ALL of it on rebake/unload — a
    /// full AABB rectangle spilling into a neighbor landblock would orphan phantom
    /// entries on this landblock's unload since they'd be keyed in the neighbor),
    /// and the faithful ring (`add_all_outside_cells_sphere`) still floods this
    /// landblock's boundary cell — where the static IS registered — when a player
    /// approaches across the boundary from the resident neighbor.
    ///
    /// Idempotent: clears this landblock's prior OUTDOOR per-cell static entries
    /// (full cell ids whose low word is an outdoor `1..=64`) before re-registering;
    /// INDOOR per-cell statics (low word `>= 0x100`, the Phase C feed) are left
    /// untouched. Returns the number of `(cell, static)` registrations made.
    pub fn bake_outdoor_static_overlap_for_landblock(
        &mut self,
        landblock_high: u32,
        overlap_enabled: bool,
    ) -> usize {
        self.bump_collision_rev();
        let lb_high = continent_landblock_key(landblock_high);
        // Idempotency: drop this landblock's prior OUTDOOR per-cell entries so a
        // re-bake (the live STATIC_BSP_PENDING drain runs per landblock load)
        // never double-registers.
        self.clear_outdoor_static_overlap_for_landblock(lb_high);

        // Never register into a non-resident landblock (loading-virus bound). The
        // home landblock must be resident (its terrain heights loaded) for the
        // faithful ring to ever route a mover here at all.
        if !self.terrain_landblock_resident(lb_high) {
            return 0;
        }
        // Snapshot the source statics (clone the Arc'd Vec) to release the shared
        // borrow before the per-cell `Arc::make_mut` insert.
        let statics = match self.statics_physics_bsp.get(&lb_high) {
            Some(v) => v.clone(),
            None => return 0,
        };
        if statics.is_empty() {
            return 0;
        }

        let is_dericost = (lb_high & 0x8000) != 0;
        let y_offset = if is_dericost { DERICOST_Y_OFFSET } else { 0.0 };
        let continent_bit = if is_dericost { 0x8000 } else { 0 };

        // This landblock's GLOBAL land-cell range: blockX*8 ..= blockX*8+7
        // (BlockSide = 8 cells/landblock). The overlap rectangle is clamped to
        // this so the bake stays inside the resident landblock.
        let block_x = ((lb_high >> 24) & 0xFF) as i32;
        let block_y = ((lb_high >> 16) & 0xFF) as i32;
        let (lb_min_x, lb_max_x) = (block_x * 8, block_x * 8 + 7);
        let (lb_min_y, lb_max_y) = (block_y * 8, block_y * 8 + 7);

        let mut registrations = 0usize;
        for bsp in &statics {
            let aabb = bsp.world_aabb();
            if aabb.is_empty() {
                continue;
            }
            // The [min..=max] land-cell rectangle (or, when overlap is off, the
            // single home cell from the AABB centre). `floor(world / 24)` is the
            // global landcell index (same conversion as the ring's per-sphere
            // `floor(point/24)`); `lcoord_to_cellid` packs it back to a full id.
            let (min_gx, max_gx, min_gy, max_gy) = if overlap_enabled {
                (
                    (aabb.min.x / CELL_SIZE).floor() as i32,
                    (aabb.max.x / CELL_SIZE).floor() as i32,
                    ((aabb.min.y - y_offset) / CELL_SIZE).floor() as i32,
                    ((aabb.max.y - y_offset) / CELL_SIZE).floor() as i32,
                )
            } else {
                let c = aabb.center();
                let gx = (c.x / CELL_SIZE).floor() as i32;
                let gy = ((c.y - y_offset) / CELL_SIZE).floor() as i32;
                (gx, gx, gy, gy)
            };
            // Clamp to this landblock's cell grid (loading-virus bound).
            let min_gx = min_gx.max(lb_min_x);
            let max_gx = max_gx.min(lb_max_x);
            let min_gy = min_gy.max(lb_min_y);
            let max_gy = max_gy.min(lb_max_y);

            let mut gx = min_gx;
            while gx <= max_gx {
                let mut gy = min_gy;
                while gy <= max_gy {
                    let cell_id = lcoord_to_cellid(gx, gy) | continent_bit;
                    // Residency gate (always true after the home-landblock clamp,
                    // but kept as the explicit loading-virus guard the plan calls
                    // for so the rule survives any future clamp change).
                    if self.terrain_landblock_resident(cell_id) {
                        Arc::make_mut(&mut self.cell_static_physics_bsp)
                            .entry(cell_id)
                            .or_default()
                            .push(bsp.clone());
                        registrations += 1;
                    }
                    gy += 1;
                }
                gx += 1;
            }
        }
        registrations
    }

    /// Phase D / WS7: drop this landblock's OUTDOOR per-cell static overlap
    /// entries from [`Self::cell_static_physics_bsp`] — full cell ids in this
    /// landblock whose low word is an outdoor cell index (`1..=64`). INDOOR
    /// per-cell statics (low word `>= 0x100`, the Phase C feed) are preserved, so
    /// a surface landblock that carries BOTH outdoor terrain statics and indoor
    /// env-cell statics keeps the latter. Called for idempotency at the head of
    /// [`Self::bake_outdoor_static_overlap_for_landblock`] (the broader
    /// [`Self::clear_cells_for_landblock`] also clears these on landblock unload).
    /// Returns the removed static count.
    pub fn clear_outdoor_static_overlap_for_landblock(&mut self, landblock_high: u32) -> usize {
        self.bump_collision_rev();
        let lb_key = continent_landblock_key(landblock_high);
        let mut removed = 0usize;
        Arc::make_mut(&mut self.cell_static_physics_bsp).retain(|cell_id, v| {
            let low = cell_id & 0x7FFF;
            if continent_landblock_key(*cell_id) == lb_key && (1..=64).contains(&low) {
                removed += v.len();
                false
            } else {
                true
            }
        });
        removed
    }

    /// Phase D / WS1: install a landblock's 9×9 terrain corner-height grid
    /// (`vx * 9 + vy` order — the same layout `WorldState::terrain_heights` /
    /// `terrain_height_at` use). `landblock_id` is normalized to the high-word
    /// key (`& 0xFFFF_0000`) so callers may pass either `0xXXYY0000` or any cell
    /// id in the landblock. Idempotent — a re-load overwrites. This is the
    /// residency signal the faithful outdoor ring keys on
    /// ([`Self::terrain_landblock_resident`]) and the corner source the
    /// terrain-triangle build (WS2/WS3) reads. Mirrors the Phase C BSP staging
    /// (fed by the wasm landblock-load path, WS8).
    pub fn populate_terrain_heights(&mut self, landblock_id: u32, heights: [f32; 81]) {
        self.bump_collision_rev();
        Arc::make_mut(&mut self.terrain_heights).insert(continent_landblock_key(landblock_id), heights);
    }

    /// Phase D / WS1: drop a landblock's terrain heights on unload (parallel to
    /// `clear_*_for_landblock`). Returns `true` if an entry was removed.
    pub fn clear_terrain_heights_for_landblock(&mut self, landblock_id: u32) -> bool {
        self.bump_collision_rev();
        Arc::make_mut(&mut self.terrain_heights)
            .remove(&continent_landblock_key(landblock_id))
            .is_some()
    }

    /// Phase D / WS1: is the landblock containing `cell_id` resident (terrain
    /// heights loaded)? `LScape::get_landcell` returns a live outdoor cell only
    /// when its landblock is loaded; the faithful ring still adds a NULL entry on
    /// a non-resident lookup (`add_outside_cell`, objcell.rs:553).
    pub fn terrain_landblock_resident(&self, cell_id: u32) -> bool {
        self.terrain_heights.contains_key(&continent_landblock_key(cell_id))
    }

    /// spawnz (2026-10-18): record that one collision part
    /// (`LANDBLOCK_COLLISION_BUILDINGS` / `LANDBLOCK_COLLISION_STATICS`) of
    /// `cell_id`'s landblock is in the scene. The wasm calls this after it has
    /// drained that part's queued geometry (buildings, statics), never before.
    pub fn mark_landblock_collision_part(&mut self, cell_id: u32, part: u8) {
        *self.landblock_collision_parts.entry(continent_landblock_key(cell_id)).or_insert(0) |= part;
    }

    /// spawnz: are `cell_id`'s landblock's terrain heights, buildings and
    /// statics all in the scene — every floor `remote_ground_at` can find?
    pub fn landblock_collision_ready(&self, cell_id: u32) -> bool {
        self.terrain_landblock_resident(cell_id)
            && self
                .landblock_collision_parts
                .get(&continent_landblock_key(cell_id))
                .is_some_and(|parts| parts & LANDBLOCK_COLLISION_ALL == LANDBLOCK_COLLISION_ALL)
    }

    /// Phase D / WS1: the 9×9 corner-height grid for `cell_id`'s landblock, or
    /// `None` when the landblock isn't resident. The corner source the
    /// terrain-triangle build (WS2/WS3) and the outdoor cell AABB read.
    pub fn terrain_cell_heights(&self, cell_id: u32) -> Option<&[f32; 81]> {
        self.terrain_heights.get(&continent_landblock_key(cell_id))
    }

    /// Phase D / WS1: count of resident terrain landblocks. Diagnostic / tests.
    pub fn terrain_heights_count(&self) -> usize {
        self.terrain_heights.len()
    }

    /// Phase E3.6: stage a landblock's 9×9 terrain TYPE codes (`vx*9+vy` order,
    /// `(terrain>>2)&0x1F`) for the faithful outdoor water classifier. Mirrors
    /// [`Self::populate_terrain_heights`]; the wasm feed passes the same
    /// `terrain_codes` array it already computes for the render heightmap.
    pub fn populate_terrain_water_codes(&mut self, landblock_id: u32, codes: [u8; 81]) {
        self.bump_collision_rev();
        Arc::make_mut(&mut self.terrain_water_codes).insert(continent_landblock_key(landblock_id), codes);
    }

    /// Phase E3.6: drop a landblock's terrain water codes on unload (parallel to
    /// [`Self::clear_terrain_heights_for_landblock`]). `true` if an entry existed.
    pub fn clear_terrain_water_codes_for_landblock(&mut self, landblock_id: u32) -> bool {
        self.bump_collision_rev();
        Arc::make_mut(&mut self.terrain_water_codes)
            .remove(&continent_landblock_key(landblock_id))
            .is_some()
    }

    /// Phase E3.6: the 9×9 terrain-type-code grid for `cell_id`'s landblock, or
    /// `None` when the landblock isn't resident (⇒ the outdoor cell is NotWater).
    pub fn terrain_cell_water_codes(&self, cell_id: u32) -> Option<&[u8; 81]> {
        self.terrain_water_codes.get(&continent_landblock_key(cell_id))
    }

    /// Terrain→EnvCell entry (2026-06-02): register a cell-membership
    /// tree (`CellStruct.cell_bsp` + frame) for `cell_id`. Drained from
    /// the wasm bundle's `CELL_MEMBERSHIP_PENDING` pile each TickMovement,
    /// the same cadence as the physics-BSP drain.
    pub fn insert_cell_membership(&mut self, cell_id: u32, membership: CellMembership) {
        self.bump_collision_rev();
        Arc::make_mut(&mut self.cell_membership).insert(cell_id, Arc::new(membership));
    }

    /// Count of cells with a registered membership tree. Diagnostic only.
    pub fn cell_membership_count(&self) -> usize {
        self.cell_membership.len()
    }

    /// The precise cell-membership BSP (`CellStruct.cell_bsp`) for `cell_id`, if
    /// resident. Phase E3.2: drives `SceneObjCell::point_in_cell` (replacing the
    /// looser AABB) so `find_cell_list` re-seats `check_cell` precisely across
    /// portal boundaries.
    pub fn cell_membership(&self, cell_id: u32) -> Option<&Arc<CellMembership>> {
        self.cell_membership.get(&cell_id)
    }

    /// BSP collision (PASS 1, 2026-06-02): the authoritative "is the
    /// player capsule solid at this world pose" test, using the
    /// faithful ACE `BSPNode.sphere_intersects_solid` walk.
    ///
    /// Lowers the player capsule to ACE's two collision spheres
    /// (`NumSphere == 2`, `PartArray.cs`): a LOW sphere at
    /// `feet + radius` and a HIGH sphere at `head − radius`, both of
    /// `radius`. (`feet_world_z` is the bottom of the capsule;
    /// `height` its full extent.) Each sphere center is transformed
    /// into the cell-local frame and tested against the BSP. Returns
    /// `true` if EITHER sphere is solid.
    ///
    /// Returns `false` when the cell has no registered physics BSP —
    /// the integrator falls back to the flat-triangle solver in that
    /// case, so an unbaked / BSP-less cell never blocks spuriously.
    pub fn cell_physics_bsp_solid(
        &self,
        cell_id: u32,
        center_world_xy: (f32, f32),
        feet_world_z: f32,
        radius: f32,
        height: f32,
    ) -> bool {
        let Some(bsp) = self.cell_physics_bsp.get(&cell_id) else {
            return false;
        };
        // ACE two-sphere cylinder (low + high). The low sphere sits one
        // radius above the feet; the high sphere one radius below the
        // head. For a capsule shorter than 2·radius these collapse
        // toward the middle — still a valid (degenerate) two-sphere
        // probe.
        let low_z = feet_world_z + radius;
        let high_z = feet_world_z + (height - radius).max(radius);
        for cz in [low_z, high_z] {
            let world_center = Vector3::new(center_world_xy.0, center_world_xy.1, cz);
            let local_center = bsp.world_to_local(world_center);
            let sphere = holtburger_common::Sphere {
                center: local_center,
                radius,
            };
            if bsp.tree.sphere_intersects_solid(&sphere, true, &bsp.polys) {
                return true;
            }
        }
        false
    }

    /// BSP collision (M5, 2026-06-02): the PLACEMENT query against a cell's
    /// physics BSP — the adjust/widen variant of [`Self::cell_physics_bsp_solid`].
    /// Runs ACE `BSPTree.placement_insert` (holtburger-dat `placement_insert_bsp`)
    /// for the body's two-sphere cylinder, transformed into the cell-local frame.
    ///
    /// `world_sphere_centers[0..num_sphere]` are GLOBAL-meter sphere centers
    /// (same frame `cell_physics_bsp_solid` takes); `radius` the shared cylinder
    /// radius; `clear_cell` ACE's `centerCheck` (`true` for an ordinary
    /// solid-side query). Returns the placement state plus, on `Adjusted`, the
    /// net WORLD-space displacement to apply to the body (the cell-local result
    /// rotated back out by the cell orientation; `zero` otherwise). `None` when
    /// the cell has no registered physics BSP (mirrors `cell_physics_bsp_solid`
    /// returning `false` — an unbaked / BSP-less cell never blocks).
    ///
    /// INERT — not invoked by the live integrator; exercised by M5 unit tests
    /// and the M4 `placement_insert` bridge (`collision::bsp_cell_collision_fn`).
    pub fn cell_physics_bsp_placement(
        &self,
        cell_id: u32,
        world_sphere_centers: &[Vector3],
        radius: f32,
        num_sphere: u8,
        clear_cell: bool,
    ) -> Option<(holtburger_dat::physics::PlacementState, Vector3)> {
        let bsp = self.cell_physics_bsp.get(&cell_id)?;
        let n = (num_sphere as usize).min(2).min(world_sphere_centers.len());
        let mut local = [holtburger_common::Sphere {
            center: Vector3::zero(),
            radius: 0.0,
        }; 2];
        for i in 0..n {
            local[i] = holtburger_common::Sphere {
                center: bsp.world_to_local(world_sphere_centers[i]),
                radius,
            };
        }
        let probe = bsp
            .tree
            .placement_insert_bsp(&local, num_sphere, clear_cell, &bsp.polys);
        let world_disp = match probe.state {
            holtburger_dat::physics::PlacementState::Adjusted => {
                bsp.orientation.rotate_vector(probe.local_displacement)
            }
            _ => Vector3::zero(),
        };
        Some((probe.state, world_disp))
    }

    /// Phase 6 step D: portal neighbours of `cell_id`. Empty slice if
    /// the cell isn't in the graph (no EnvCell loaded yet, or an
    /// outdoor cell). Phase E may want an iterator; today the slice
    /// is plenty.
    ///
    /// PORTAL-GRAPH-SPLIT (2026-08-11): reads [`Self::cell_adjacency`] —
    /// the WALKABLE edges only. Every caller of this accessor is a
    /// transit consumer (`current_cell`'s re-seat, the camera's
    /// `clip_segment_to_cell_space` walk, and `faithful_bridge`'s
    /// `build_cell_inner`, which is modelling retail's
    /// `CCellPortal::GetOtherCell` list and therefore always meant
    /// `portals[]` and never the PVS). Renderers want
    /// [`Self::cell_visibility_neighbours`].
    pub fn cell_portal_neighbours(&self, cell_id: u32) -> &[u32] {
        self.cell_adjacency
            .get(&cell_id)
            .map(|v| v.as_slice())
            .unwrap_or(&[])
    }

    /// PORTAL-GRAPH-SPLIT (2026-08-11): visibility neighbours of
    /// `cell_id` — the UNION of portal-direct edges and the DAT-baked
    /// `visible_cells[]` PVS. This is what `render_set` walks; it is a
    /// superset of [`Self::cell_portal_neighbours`] and must not be used
    /// to decide where a body may travel.
    pub fn cell_visibility_neighbours(&self, cell_id: u32) -> &[u32] {
        self.cell_portal_graph
            .get(&cell_id)
            .map(|v| v.as_slice())
            .unwrap_or(&[])
    }

    /// Phase 6 step D: derive the cell id containing `pos`. Outdoor
    /// poses re-use `WorldPosition::derived_outdoor_cell_id` (which
    /// already implements the 8x8 grid lookup). Indoor poses scan the
    /// `cell_aabbs` cache for the first AABB in this landblock that
    /// contains the global `(x, y, z)` — multiple Z-stacked cells
    /// share an XY footprint, so the Z component is what discriminates
    /// floors. Returns `pos.landblock_id` unchanged if no match — the
    /// per-frame culling layer treats that as "stay on whatever cell
    /// we last saw" rather than blanking the world.
    pub fn current_cell(&self, pos: &WorldPosition) -> u32 {
        if pos.landblock_id == Guid::NULL {
            return 0;
        }
        if !pos.is_indoors() {
            // Outdoor: derive from the 8x8 grid. `derived_outdoor_cell_id`
            // returns the low-word index; OR with the landblock high
            // word to get the full cell id.
            let lb_high = pos.landblock_id.0 & 0xFFFF_0000;
            return match pos.derived_outdoor_cell_id() {
                Some(low) => lb_high | low,
                None => pos.landblock_id.0,
            };
        }
        let global = pos.global_coords();
        // cur_cell continuity (2026-07-18, soak-10 §4 seam fix). Retail
        // carries `CPhysicsObj::cur_cell` as CONTINUOUS state, updated only
        // through the transit walk (`insert_into_cell` acclient.c:311632 /
        // `find_cell_list`'s `point_in_cell` re-seat :313300/:347935) — it
        // never re-derives "which cell am I in" from scratch. The pose's
        // carried cell id IS our cur_cell (stamped by the transition
        // marshalling each slice), so:
        //   1. Trust it while the point is still inside it (precise
        //      membership BSP, AABB fallback) — a point ON a shared portal
        //      plane stays with the cell it was in, exactly like retail.
        //   2. Else prefer the carried cell's PORTAL NEIGHBOURS — a mover
        //      can only have left through a portal (the transit handoff).
        //   3. Only then the global AABB scan (teleports / stale ids).
        // Without this, seam points resolved by HashMap-iteration order over
        // OVERLAPPING loose AABBs (45°-rotated cells overlap heavily near
        // portals) — live-observed as nondeterministic 0x16E↔0x16A flapping
        // at the Holtburg grocer seam (81,33), wedging the faithful driver
        // against the wrong cell's BSP in every direction.
        let carried = pos.landblock_id.0;
        // Wedge fix (task #12, 2026-07-20): step 1/2 are RADIUS-aware, like
        // retail's candidate gathering (`CCellStruct::sphere_intersects_cell`,
        // acclient.c:355503 — sphere gating in `find_transit_cells`, ACE
        // EnvCell.cs:311). A capsule straddling a hairline seam gap keeps its
        // carried cell instead of falling through to the loose-AABB scan (the
        // live 0x16E↔0x16A grocer mislabel / academy-seam wedge class). The
        // final label among neighbours still prefers the bare-point owner
        // (retail's winner pick is point_in_cell, ObjCellList.cs:365-384) —
        // the sphere test only rescues the no-owner gap case.
        if self.cell_contains_point(carried, global) {
            return carried;
        }
        // PORTAL-SMALL (2026-08-11): the two neighbour filters were inline
        // copies of `is_envcell_id`'s OLD open-ended form, so they admitted the
        // `0xFFFE`/`0xFFFF` outdoor sentinel as a candidate cell. Use the
        // helper — one closed range, one definition, and the sentinel is
        // rejected before the containment query instead of inside it.
        for &nb in self.cell_portal_neighbours(carried) {
            if is_envcell_id(nb) && self.cell_contains_point(nb, global) {
                return nb;
            }
        }
        // No bare-point owner — the gap rescue. Carried first (sticky, like
        // retail's curr_cell continuity), then portal neighbours.
        if self.cell_contains_sphere(carried, global, PLAYER_CAPSULE_RADIUS) {
            return carried;
        }
        for &nb in self.cell_portal_neighbours(carried) {
            if is_envcell_id(nb)
                && self.cell_contains_sphere(nb, global, PLAYER_CAPSULE_RADIUS)
            {
                return nb;
            }
        }
        // Indoor fallback: scan cached AABBs in this landblock for
        // containment. EnvCells stack vertically so this is a 3D
        // point-in-AABB test, not an XY one — the Z component is what
        // disambiguates floors.
        //
        // PORTAL-SMALL (2026-08-11): the scan is EnvCell-keyed and had no
        // predicate at all, so anything keyed into `cell_aabbs` under a
        // sentinel low word could be returned as the player's cell label —
        // the third site of the same class as the two neighbour filters
        // above, and the only one where the wrong id would actually be
        // RETURNED rather than merely queried. Outdoor cells are never in
        // this map (see the `cell_aabbs` field doc), so the filter costs
        // nothing real.
        let lb_high = pos.landblock_id.0 & 0xFFFF_0000;
        for (&cell_id, aabb) in self.cell_aabbs.iter() {
            if (cell_id & 0xFFFF_0000) != lb_high || !is_envcell_id(cell_id) {
                continue;
            }
            if aabb.is_empty() {
                continue;
            }
            if global.x >= aabb.min.x
                && global.x <= aabb.max.x
                && global.y >= aabb.min.y
                && global.y <= aabb.max.y
                && global.z >= aabb.min.z
                && global.z <= aabb.max.z
            {
                return cell_id;
            }
        }
        pos.landblock_id.0
    }

    /// cur_cell continuity helper (2026-07-18): does `global` lie inside
    /// `cell_id`? Precise membership BSP when resident
    /// (`CCellStruct::point_in_cell`, acclient.c:355496 — the same walk the
    /// faithful driver's `point_in_cell` re-seat uses), loose AABB as the
    /// pre-membership fallback. `false` for non-resident cells (including
    /// the widened `lb|0xFFFF` outside marker) so callers fall through to
    /// their next candidate.
    fn cell_contains_point(&self, cell_id: u32, global: Vector3) -> bool {
        if let Some(m) = self.cell_membership.get(&cell_id) {
            return m.tree.point_inside_cell(&m.world_to_local(global));
        }
        match self.cell_aabbs.get(&cell_id) {
            Some(a) if !a.is_empty() => {
                global.x >= a.min.x
                    && global.x <= a.max.x
                    && global.y >= a.min.y
                    && global.y <= a.max.y
                    && global.z >= a.min.z
                    && global.z <= a.max.z
            }
            _ => false,
        }
    }

    /// Radius-aware membership (wedge fix, task #12 2026-07-20): does the
    /// capsule of `radius` around `global` REACH `cell_id`? Retail's candidate
    /// gathering is exactly this sphere test
    /// (`CCellStruct::sphere_intersects_cell`, acclient.c:355503; ACE
    /// EnvCell.cs:311 `sphere_intersects_cell`); only the winner pick among
    /// candidates is bare-point. Used by `current_cell` as the NO-OWNER gap
    /// rescue: a point in a hairline seam gap (no cell's hull claims it)
    /// resolves to the nearest cell the capsule still touches instead of
    /// falling through to the loose-AABB landblock scan or a wrong-cell
    /// label. AABB fallback is radius-expanded for pre-membership cells.
    fn cell_contains_sphere(&self, cell_id: u32, global: Vector3, radius: f32) -> bool {
        if let Some(m) = self.cell_membership.get(&cell_id) {
            let local = m.world_to_local(global);
            return m.tree.sphere_intersects_cell(&local, radius)
                != holtburger_dat::physics::CellBound::Outside;
        }
        match self.cell_aabbs.get(&cell_id) {
            Some(a) if !a.is_empty() => {
                global.x >= a.min.x - radius
                    && global.x <= a.max.x + radius
                    && global.y >= a.min.y - radius
                    && global.y <= a.max.y + radius
                    && global.z >= a.min.z - radius
                    && global.z <= a.max.z + radius
            }
            _ => false,
        }
    }

    /// Arrival/placement begin-cell resolver (task #12 fix 2, 2026-07-20).
    /// For a FRESH server-authored pose (login / teleport arrival) the pose's
    /// carried cell id is a server claim, not transit continuity — so the
    /// topological portal-neighbour walk `current_cell` does (step 2) is
    /// WRONG here: a neighbour's loose AABB can steal a point whose true
    /// owner is elsewhere in the landblock (live 2026-07-20: login at the
    /// grocer (81,33,94.35) labeled 0xA9B4016E ran placement against
    /// neighbour 0xA9B4016A and found nothing). Retail's arrival resolution
    /// (`CPhysicsObj::AdjustPosition` → `CEnvCell::find_visible_child_cell`,
    /// acclient.c:319117/:349698) never widens past the given cell's own
    /// visibility: given cell first (bare point, then capsule rescue), then
    /// the landblock scan for the true owner — precise membership hulls
    /// FIRST, loose AABBs only after — and finally the carried id unchanged
    /// (the caller's residency guard / search-miss fallback handles it).
    pub fn current_cell_for_arrival(&self, pos: &WorldPosition) -> u32 {
        if pos.landblock_id == Guid::NULL {
            return 0;
        }
        if !pos.is_indoors() {
            return self.current_cell(pos);
        }
        let global = pos.global_coords();
        let carried = pos.landblock_id.0;
        if self.cell_contains_point(carried, global)
            || self.cell_contains_sphere(carried, global, PLAYER_CAPSULE_RADIUS)
        {
            return carried;
        }
        let lb_high = carried & 0xFFFF_0000;
        // Precise membership hulls first — the true geometric owner.
        // PORTAL-SMALL (2026-08-11): both landblock scans below filtered with
        // an inline `< 0x100`, i.e. the OPEN-ENDED half of `is_envcell_id`, so
        // a sentinel-keyed entry passed. Same helper, same closed range as
        // `current_cell`'s scan.
        for (&cell_id, m) in self.cell_membership.iter() {
            if (cell_id & 0xFFFF_0000) != lb_high || !is_envcell_id(cell_id) {
                continue;
            }
            if m.tree.point_inside_cell(&m.world_to_local(global)) {
                return cell_id;
            }
        }
        // Loose AABBs only for cells without a resident membership hull.
        for (&cell_id, aabb) in self.cell_aabbs.iter() {
            if (cell_id & 0xFFFF_0000) != lb_high
                || !is_envcell_id(cell_id)
                || self.cell_membership.contains_key(&cell_id)
                || aabb.is_empty()
            {
                continue;
            }
            if global.x >= aabb.min.x
                && global.x <= aabb.max.x
                && global.y >= aabb.min.y
                && global.y <= aabb.max.y
                && global.z >= aabb.min.z
                && global.z <= aabb.max.z
            {
                return cell_id;
            }
        }
        carried
    }

    /// Terrain→EnvCell entry (2026-06-02): when the player's predicted
    /// pose is still flagged OUTDOOR but the capsule has reached a
    /// loaded EnvCell's hull, return that cell's full 32-bit id so the
    /// caller can flip `landblock_id` locally and engage indoor
    /// collision THIS tick — the client-local analogue of ACE
    /// `check_building_transit` (which sets `HitsInteriorCell` the moment
    /// a sphere intersects the cell, acclient.c:348139). Mirrors retail:
    /// the client decides cell membership from geometry every tick, not
    /// from a server packet.
    ///
    /// Broad-phase: the radius-padded `cell_aabbs` of the player's
    /// landblock (same scan + landblock-high filter as `current_cell`).
    /// Narrow-phase: the cell's `cell_bsp` membership tree (plane-only
    /// [`BspNode::sphere_intersects_cell`]). Cells with no parsed
    /// `cell_bsp` fall back to plain (unpadded) AABB containment. First
    /// match wins, matching `current_cell`'s ordering once indoors.
    /// Returns `None` when the pose is indoors/null or no cell is
    /// entered. `radius` MUST be the same capsule radius the indoor
    /// wall-clamp uses, so the flip distance matches where collision
    /// engages.
    pub fn entered_envcell_for_outdoor_pose(
        &self,
        pos: &WorldPosition,
        radius: f32,
    ) -> Option<u32> {
        if pos.landblock_id == Guid::NULL || pos.is_indoors() {
            return None;
        }
        let global = pos.global_coords();
        // Collision round 2 (critic issue 3): retail can only reach an
        // EnvCell from outdoors through the building portals of the landcells
        // the sphere overlaps (`CLandCell::find_transit_cells`
        // acclient.c:355423 → `CBuildingObj::find_building_transit_cells`
        // :719068 → `CEnvCell::check_building_transit` :348110). The old scan
        // took EVERY EnvCell hull in the landblock — tunnel and dungeon rooms
        // no door leads to. Candidates are now exactly those building-portal
        // cells; before the landblock's buildings are registered there are
        // none (retail builds a landblock's buildings with the landblock,
        // `CLandBlock::init_buildings` :352114, so it has no such window).
        if !self.building_portals_resident(pos.landblock_id.0) {
            return None;
        }
        let mut candidates: Vec<u32> = Vec::new();
        let gx0 = ((global.x - radius) / CELL_SIZE).floor() as i32;
        let gx1 = ((global.x + radius) / CELL_SIZE).floor() as i32;
        let gy0 = ((global.y - radius) / CELL_SIZE).floor() as i32;
        let gy1 = ((global.y + radius) / CELL_SIZE).floor() as i32;
        for gx in gx0.max(0)..=gx1.min(2039) {
            for gy in gy0.max(0)..=gy1.min(2039) {
                for &env in self.building_transit_cells(lcoord_to_cellid(gx, gy)) {
                    if !candidates.contains(&env) {
                        candidates.push(env);
                    }
                }
            }
        }
        for cell_id in candidates {
            let Some(aabb) = self.cell_aabbs.get(&cell_id).copied() else {
                continue;
            };
            if aabb.is_empty() {
                continue;
            }
            // Broad-phase: capsule centre within the AABB padded by the
            // capsule radius (so we test cells the swept sphere reaches).
            if global.x < aabb.min.x - radius
                || global.x > aabb.max.x + radius
                || global.y < aabb.min.y - radius
                || global.y > aabb.max.y + radius
                || global.z < aabb.min.z - radius
                || global.z > aabb.max.z + radius
            {
                continue;
            }
            match self.cell_membership.get(&cell_id) {
                Some(m) => {
                    let local = m.world_to_local(global);
                    if m.tree.sphere_intersects_cell(&local, radius)
                        != holtburger_dat::physics::CellBound::Outside
                    {
                        return Some(cell_id);
                    }
                }
                None => {
                    // Fallback (no parsed cell_bsp): unpadded AABB
                    // containment is the membership verdict.
                    if global.x >= aabb.min.x
                        && global.x <= aabb.max.x
                        && global.y >= aabb.min.y
                        && global.y <= aabb.max.y
                        && global.z >= aabb.min.z
                        && global.z <= aabb.max.z
                    {
                        return Some(cell_id);
                    }
                }
            }
        }
        None
    }

    /// `CEnvCell::find_transit_cells`' **check_outside** predicate
    /// (`acclient.c:348296-348325`): does a sphere of `radius` centred at
    /// `global` straddle the plane of any EXTERIOR portal of `cell_id`
    /// (`-r < N·P + d < r`)? When it does, retail pulls the outdoor terrain
    /// ring into the same CELLARRAY (`acclient.c:346729`), which is why a
    /// retail player standing at a dungeon mouth never loses terrain
    /// collision.
    ///
    /// The faithful driver consults this through
    /// [`super::faithful_bridge::SceneObjCell::wants_outside_cells`]; this
    /// method is the same test for the APPROXIMATE pipeline, which resolves a
    /// floor from a heightfield sampler rather than from a cell array.
    ///
    /// Retail tests the portal's PLANE, not the portal polygon's extent — so
    /// falling straight down beside a cave mouth keeps terrain in the array
    /// for the whole descent. That is deliberate and is what the "jump off the
    /// side of the entrance" report needs.
    pub fn cell_straddles_exterior_portal(
        &self,
        cell_id: u32,
        global: holtburger_common::Vector3,
        radius: f32,
    ) -> bool {
        for (n, d) in super::faithful_bridge::exterior_portal_planes(self, cell_id) {
            let dist = n.x * global.x + n.y * global.y + n.z * global.z + d;
            // acclient.c:348313-348318: the band is `radius + 0.0002`.
            let band = radius + super::faithful_bridge::STRADDLE_EPSILON;
            if dist > -band && dist < band {
                return true;
            }
        }
        false
    }

    /// Does this cell carry at least one outdoor-exit portal edge? True
    /// when any neighbour has the AC outdoor-exit sentinel in its low 16
    /// bits (`>= 0xFFFE`, typically `0xFFFF`). A building's ground-floor
    /// exit room qualifies; an attic reachable only through interior
    /// portals does not. The B11 exit machinery uses it to relax the
    /// cell-AABB containment net at a building's doorway (see
    /// `movement/system.rs`).
    ///
    /// PORTAL-GRAPH-SPLIT (2026-08-11): reads [`Self::cell_adjacency`] —
    /// "is there a door out of this room" is a movement question. Retail
    /// only ever writes the sentinel into a `CellPortal.other_cell_id`,
    /// so on well-formed DAT data the adjacency and union answers agree;
    /// asking adjacency makes that a guarantee instead of a hope. The
    /// structurally identical test inside
    /// `compute_visibility_with_frustum`'s OUTDOOR branch deliberately
    /// stays on the union — that one is a render decision.
    pub fn cell_has_outdoor_exit(&self, cell_id: u32) -> bool {
        self.cell_adjacency
            .get(&cell_id)
            .map(|edges| edges.iter().any(|&n| (n & 0xFFFF) >= 0xFFFE))
            .unwrap_or(false)
    }

    /// Interior twin of [`Self::cell_has_outdoor_exit`] (2026-06-15): true
    /// when the player at `pose` is straddling an INTERIOR room-to-room
    /// doorway of `cell_id`. Used by the movement system to relax the
    /// cell-AABB containment net (`clamp_delta_to_cell_interior`) at interior
    /// doorways too — otherwise a multi-cell building (e.g. a Holtburg
    /// cottage: cell 0xA9B40101 has only interior portals, no outdoor exit)
    /// boxes the player at the current room's AABB face = an invisible wall
    /// between rooms.
    ///
    /// A portal neighbour qualifies only when ALL hold:
    ///   (a) it is NOT an outdoor-exit sentinel (`< 0xFFFE`);
    ///   (b) it is a currently-LOADED EnvCell (present in `cell_aabbs`) — a
    ///       room we can actually cross into;
    ///   (c) the capsule centre is within `radius` of that neighbour's AABB —
    ///       i.e. we are physically AT the shared doorway.
    ///
    /// PORTAL-GRAPH-SPLIT (2026-08-11): the edge source is now
    /// [`Self::cell_adjacency`], so a `visible_cells[]` PVS edge cannot
    /// even be offered here. Before the split this walked the union, and
    /// the geometric near-test (c) was the ONLY thing standing between a
    /// PVS edge and a relaxed containment net — which held exactly as
    /// long as no PVS-visible room happened to have its AABB within a
    /// capsule radius of the player. That is a coincidence, not an
    /// invariant: the loose cell AABBs of 45°-rotated dungeon cells
    /// overlap heavily, and a room three walls away can easily sit
    /// `radius` from a pose. Test (c) is retained — it is still what
    /// restricts the relaxation to the doorway straddle rather than the
    /// whole room — but it is no longer load-bearing for PVS safety.
    pub fn at_interior_doorway(&self, pose: &WorldPosition, cell_id: u32, radius: f32) -> bool {
        let lb_high = cell_id & 0xFFFF_0000;
        let global = pose.global_coords();
        self.cell_adjacency
            .get(&cell_id)
            .map(|edges| {
                edges.iter().any(|&n| {
                    (n & 0xFFFF) < 0xFFFE
                        && (n & 0xFFFF_0000) == lb_high
                        && n != cell_id
                        && self
                            .cell_aabbs
                            .get(&n)
                            .map(|aabb| {
                                !aabb.is_empty()
                                    && global.x >= aabb.min.x - radius
                                    && global.x <= aabb.max.x + radius
                                    && global.y >= aabb.min.y - radius
                                    && global.y <= aabb.max.y + radius
                                    && global.z >= aabb.min.z - radius
                                    && global.z <= aabb.max.z + radius
                            })
                            .unwrap_or(false)
                })
            })
            .unwrap_or(false)
    }

    /// EnvCell→terrain EXIT (B11, 2026-06-09): the inverse of
    /// [`Self::entered_envcell_for_outdoor_pose`]. When the player's
    /// predicted pose is flagged INDOOR but the capsule has left the
    /// current EnvCell's hull AND every portal-connected indoor
    /// neighbour, return the outdoor LandCell id the global XY falls in
    /// so the caller can flip `landblock_id` back to outdoor and re-
    /// engage the outdoor collision path THIS tick.
    ///
    /// Why this exists: the entry flip latches `is_indoors()` the moment
    /// the capsule reaches a cottage/mansion hull, but nothing ever
    /// re-derives the cell membership on the way out. Once latched, the
    /// indoor `clamp_delta_to_cell_interior` net boxes the capsule centre
    /// inside the cell AABB forever — you can walk INTO a house but the
    /// doorway becomes an invisible wall on the way OUT (the B11 bug).
    /// Retail `check_building_transit` re-evaluates membership from
    /// geometry every tick in BOTH directions; this restores the exit
    /// half so entry and exit are symmetric.
    ///
    /// Broad+narrow phase mirror the entry test, run in reverse:
    ///   - broad: still within the current cell's radius-padded AABB?
    ///   - narrow: the current cell's `cell_membership` BSP, plus a
    ///     bounded BFS over [`Self::cell_adjacency`] indoor neighbours
    ///     (foyer-chain mansions hold several interior cells — you only
    ///     exit once you've left ALL of them). Outdoor-exit sentinel
    ///     edges (`>= 0xFFFE`) are NOT followed: they ARE the outdoors.
    ///
    /// PORTAL-GRAPH-SPLIT (2026-08-11): that BFS used to run over the
    /// UNION graph, which is what made [`EXIT_INDOOR_BFS_MAX_CELLS`]
    /// misfire — see that constant's note. It also made the walk
    /// semantically wrong: "have I left every room I could walk to" is
    /// not "have I left every room I can see".
    ///
    /// Guard: returns `None` when the current cell has no
    /// `cell_membership` entry (indoor geometry not baked yet) so a
    /// half-loaded cell never spuriously ejects the player mid-room. The
    /// BFS is capped at [`EXIT_INDOOR_BFS_MAX_CELLS`] cells; on overflow
    /// it returns `None` (stay indoors) rather than risk ejecting from a
    /// pathologically large structure. `radius` MUST match the capsule
    /// radius the entry test + indoor wall-clamp use so entry and exit
    /// engage at the same distance.
    ///
    /// The returned id shares the current landblock high word and is
    /// derived purely from the (landblock-local) `coords`, so
    /// `global_coords()` is preserved across the flip — no teleport.
    pub fn exited_envcell_to_outdoor(
        &self,
        pos: &WorldPosition,
        radius: f32,
    ) -> Option<u32> {
        if pos.landblock_id == Guid::NULL || !pos.is_indoors() {
            return None;
        }
        let current = self.current_cell(pos);
        // Don't eject from a cell whose membership geometry hasn't baked.
        if !self.cell_membership.contains_key(&current) {
            return None;
        }
        let global = pos.global_coords();
        // Is the capsule still inside `cell_id`? Broad-phase AABB reject
        // first (cheap), then the membership BSP (or unpadded-AABB
        // fallback when a cell has no parsed `cell_bsp`) — identical
        // verdict logic to `entered_envcell_for_outdoor_pose`.
        let still_inside = |cell_id: u32| -> bool {
            if let Some(aabb) = self.cell_aabbs.get(&cell_id) {
                if !aabb.is_empty()
                    && (global.x < aabb.min.x - radius
                        || global.x > aabb.max.x + radius
                        || global.y < aabb.min.y - radius
                        || global.y > aabb.max.y + radius
                        || global.z < aabb.min.z - radius
                        || global.z > aabb.max.z + radius)
                {
                    return false;
                }
            }
            match self.cell_membership.get(&cell_id) {
                Some(m) => {
                    let local = m.world_to_local(global);
                    m.tree.sphere_intersects_cell(&local, radius)
                        != holtburger_dat::physics::CellBound::Outside
                }
                None => match self.cell_aabbs.get(&cell_id) {
                    Some(aabb) if !aabb.is_empty() => {
                        global.x >= aabb.min.x
                            && global.x <= aabb.max.x
                            && global.y >= aabb.min.y
                            && global.y <= aabb.max.y
                            && global.z >= aabb.min.z
                            && global.z <= aabb.max.z
                    }
                    _ => false,
                },
            }
        };
        // Still in the current cell ⇒ no exit.
        if still_inside(current) {
            return None;
        }
        // BFS the WALKABLE indoor neighbours (PORTAL-GRAPH-SPLIT: adjacency,
        // not the union — a PVS-visible room is not a room you were ever in).
        // If the capsule is inside any reachable indoor cell, we merely
        // crossed an interior portal — stay indoors (entry/`current_cell` own
        // which cell). Skip outdoor-exit sentinels; cap the walk to protect
        // against huge / malformed graphs (return None = stay indoors on
        // overflow, counted in `exit_bfs_overflows` — never silent).
        let mut visited: HashSet<u32> = HashSet::new();
        visited.insert(current);
        let mut frontier: VecDeque<u32> = VecDeque::new();
        frontier.push_back(current);
        while let Some(cell_id) = frontier.pop_front() {
            let neighbours = match self.cell_adjacency.get(&cell_id) {
                Some(n) => n,
                None => continue,
            };
            for &neighbour in neighbours {
                // The sentinel IS the outdoors — not an indoor cell to test.
                if (neighbour & 0xFFFF) >= 0xFFFE {
                    continue;
                }
                if !visited.insert(neighbour) {
                    continue;
                }
                if visited.len() > EXIT_INDOOR_BFS_MAX_CELLS {
                    self.exit_bfs_overflows
                        .set(self.exit_bfs_overflows.get().wrapping_add(1));
                    return None;
                }
                if still_inside(neighbour) {
                    return None;
                }
                frontier.push_back(neighbour);
            }
        }
        // Outside the current cell and every indoor neighbour ⇒ exited.
        // Clear the cell low-word to make the pose outdoor, then re-derive
        // the 1-64 terrain-cell index from `coords`. High word + coords
        // are unchanged ⇒ `global_coords()` is preserved across the flip.
        let outdoor = WorldPosition {
            landblock_id: Guid(pos.landblock_id.0 & 0xFFFF_0000),
            coords: pos.coords,
            rotation: pos.rotation,
        };
        Some(outdoor.normalize_outdoor_cell().landblock_id.0)
    }

    /// Phase 6 step D: compute the visible cell set rooted at
    /// `current` via BFS through `cell_portal_graph`. `depth` controls
    /// the BFS frontier — depth=1 includes the current cell plus
    /// every direct portal neighbour, depth=2 also their neighbours,
    /// etc. Depth=0 returns just `{current}`. Always includes
    /// `current` even if it isn't in the graph (e.g., outdoor cells).
    pub fn render_set(&self, current: u32, depth: u8) -> HashSet<u32> {
        let mut visited: HashSet<u32> = HashSet::new();
        if current == 0 {
            return visited;
        }
        visited.insert(current);
        if depth == 0 {
            return visited;
        }
        let mut frontier: VecDeque<(u32, u8)> = VecDeque::new();
        frontier.push_back((current, 0));
        while let Some((cell_id, hop)) = frontier.pop_front() {
            if hop >= depth {
                continue;
            }
            let neighbours = match self.cell_portal_graph.get(&cell_id) {
                Some(n) => n,
                None => continue,
            };
            for &neighbour in neighbours {
                if visited.insert(neighbour) {
                    frontier.push_back((neighbour, hop + 1));
                }
            }
        }
        visited
    }

    /// Phase 4 PView port (2026-05-25): compute the visible cell set
    /// using a view frustum, mirroring WB's
    /// `EnvCellManager.GetVisibleCells` strategy (Editors/Landscape/
    /// EnvCellManager.cs:1316). Two modes based on whether `current` is
    /// an indoor EnvCell (registered in `cell_aabbs`) or an outdoor
    /// LandCell:
    ///
    /// - **Indoor**: BFS-1 over `cell_portal_graph` (which since the
    ///   2026-05-25 visible_cells fix now reaches the full DAT-baked
    ///   PVS from any EnvCell). Each neighbour is then AABB-frustum-
    ///   culled, dropping cells the camera can't see.
    /// - **Outdoor**: iterate every loaded EnvCell AABB and keep those
    ///   the frustum intersects. This is what makes Holtburg cottage
    ///   interiors visible from outside the building — the LandCell-
    ///   to-EnvCell graph edge that retail PView's screen-space portal-
    ///   polygon clip would have produced is approximated by "any
    ///   EnvCell whose AABB straddles the camera frustum is potentially
    ///   visible".
    ///
    /// The current cell is always included (even if outdoor or out of
    /// the frustum) so callers don't lose the "where am I" anchor.
    pub fn compute_visibility_with_frustum(
        &self,
        current: u32,
        frustum: &Frustum,
    ) -> HashSet<u32> {
        let mut visible: HashSet<u32> = HashSet::new();
        if current == 0 {
            return visible;
        }
        visible.insert(current);

        let in_envcell = self.cell_aabbs.contains_key(&current);
        if in_envcell {
            // Indoor path: BFS portal-graph + frustum-prune.
            let bfs = self.render_set(current, 1);
            for cell in bfs {
                if cell == current {
                    continue;
                }
                if let Some(aabb) = self.cell_aabbs.get(&cell) {
                    if frustum.intersects_aabb(aabb) {
                        visible.insert(cell);
                    }
                } else {
                    // No AABB registered — keep (matches BFS semantics).
                    visible.insert(cell);
                }
            }
        } else {
            // Outdoor path: frustum-cull every loaded EnvCell AABB.
            // This is the LandCell↔EnvCell visibility bridge.
            //
            // Phase 6 outdoor-exit filter (2026-05-25): only include
            // EnvCells whose portal records contain at least one
            // outdoor-exit sentinel (`other_cell_id & 0xFFFF >= 0xFFFE`,
            // typically 0xFFFF). Interior-only chains (upstairs cells,
            // attics, satellite-window cells) reachable solely through
            // indoor portals stay culled — retail PView from an outdoor
            // camera wouldn't reach them either.
            //
            // Symptom this fixes: standing in Holtburg town square,
            // high-Z attic / roof cells (e.g. 0xA9B40158, 0xA9B40166,
            // 0xA9B4016B) appeared as "floating dungeons in the sky"
            // because their AABBs intersected the camera frustum even
            // though no portal-graph path from outdoor to those cells
            // exists.
            //
            // A cell qualifies as having an outdoor exit when at least
            // one neighbour in `cell_portal_graph` has low-16 bits
            // ≥ 0xFFFE (the AC outdoor-exit sentinel). Cells with no
            // entry in cell_portal_graph at all are excluded (they
            // can't be reached by anything; renderer doesn't need them
            // from outdoor).
            for (&cell, aabb) in self.cell_aabbs.iter() {
                if !frustum.intersects_aabb(aabb) {
                    continue;
                }
                let has_outdoor_exit = self
                    .cell_portal_graph
                    .get(&cell)
                    .map(|edges| {
                        edges.iter().any(|&n| (n & 0xFFFF) >= 0xFFFE)
                    })
                    .unwrap_or(false);
                if has_outdoor_exit {
                    visible.insert(cell);
                }
            }
        }
        visible
    }

    /// Phase 5 PView port (2026-05-25): full screen-space
    /// portal-polygon clipping per retail `PView::ClipPortals` /
    /// `OtherPortalClip` / `AddViewToPortals`. From `current`, walks
    /// portal-connected cells, clipping each portal polygon against
    /// the parent view polygon. Cells whose portal admits any pixels
    /// through from the camera frustum are added to the visible set.
    ///
    /// `mvp` is column-major 4×4 (the same memory layout
    /// `THREE.Matrix4.elements` produces and the same Gribb-Hartmann
    /// extraction `Frustum::from_view_projection_matrix` accepts). It
    /// must be composed in the same coord system as
    /// `cell_portal_polygons` vertices — AC world (Z-up), so JS passes
    /// `projection · matrixWorldInverse · worldRoot.matrixWorld`.
    ///
    /// `max_depth` bounds the portal traversal recursion. Retail
    /// uses no fixed limit but the per-portal clip becomes empty in
    /// a few hops; a hard cap of ~8 protects against pathological
    /// loops in malformed dat data.
    ///
    /// Always includes `current` in the visible set. Vertices behind
    /// the camera near plane (w ≤ 0) cause the entire portal polygon
    /// to be skipped in this initial implementation — proper
    /// near-plane polygon clipping is future polish. Callers that
    /// need near-portal robustness should union with
    /// `compute_visibility_with_frustum` (Phase 4 AABB cull).
    pub fn compute_visibility_with_pview(
        &self,
        current: u32,
        mvp: &[f32; 16],
        max_depth: u8,
    ) -> HashSet<u32> {
        let mut visible: HashSet<u32> = HashSet::new();
        if current == 0 {
            return visible;
        }
        visible.insert(current);

        // Initial view = full NDC viewport [-1, 1] × [-1, 1] (CCW).
        let initial_view: Vec<[f32; 2]> = vec![
            [-1.0, -1.0],
            [1.0, -1.0],
            [1.0, 1.0],
            [-1.0, 1.0],
        ];

        let mut queue: VecDeque<(u32, Vec<[f32; 2]>, u8)> = VecDeque::new();
        queue.push_back((current, initial_view, 0));

        while let Some((cell, view_poly, depth)) = queue.pop_front() {
            if depth >= max_depth {
                continue;
            }
            for portal in self.cell_portal_polygons_for(cell) {
                let neighbour = portal.other_cell_id;
                // Skip sentinel exit-portals (0xFFFE/0xFFFF) — they
                // point to outdoor LandCells with no portals of their
                // own; PView walk doesn't recurse into them.
                if (neighbour & 0xFFFF) >= 0xFFFE {
                    continue;
                }
                if visible.contains(&neighbour) {
                    continue;
                }

                // Project the polygon's 3D vertices through MVP to NDC.
                let projected = pview_project_polygon(&portal.vertices, mvp);
                if projected.is_empty() {
                    continue;
                }

                // Clip projected polygon against parent view polygon.
                let clipped =
                    pview_clip_polygon_against_polygon(&projected, &view_poly);
                if clipped.len() < 3 {
                    continue;
                }

                visible.insert(neighbour);
                queue.push_back((neighbour, clipped, depth + 1));
            }
        }
        visible
    }

    pub fn sweep_sphere_against_buildings(
        &self,
        pose: &WorldPosition,
        delta: Vector3,
        radius: f32,
    ) -> Option<crate::spatial::SweptSphereHit> {
        crate::spatial::sweep_sphere_against_aabbs(
            &self.building_aabbs_near_pose(pose),
            pose,
            delta,
            radius,
        )
    }

    /// Workstream C (3D camera collision, 2026-05-11): insert a static
    /// placement's world-space AABB into the per-landblock index.
    /// Called by the wasm bundle's `populateStaticsAabbsForLandblock`
    /// once per non-building entry in `LandblockInfo.objects`. The
    /// landblock key is the high word (`0xXXYY0000`); callers SHOULD
    /// have already masked it. Idempotent at the API level — repeated
    /// calls with the same `(landblock, entry)` accumulate (the camera
    /// sweep tolerates duplicates; deduplication would cost more in
    /// HashMap probes than we'd save).
    pub fn insert_static_aabb(&mut self, landblock_high: u32, entry: StaticAabbEntry) {
        Arc::make_mut(&mut self.statics_aabb_index)
            .entry(landblock_high)
            .or_default()
            .push(entry);
    }

    /// Workstream C: drop every static-AABB entry for the given
    /// landblock. Called when the LB unloads (mirror of
    /// `clear_building_aabbs_for_landblock`). Returns the count of
    /// removed entries for diagnostic logging.
    pub fn clear_static_aabbs_for_landblock(&mut self, landblock_high: u32) -> usize {
        match Arc::make_mut(&mut self.statics_aabb_index).remove(&landblock_high) {
            Some(v) => v.len(),
            None => 0,
        }
    }

    /// Workstream C: total static-AABB entry count across all loaded
    /// landblocks. Diagnostic only.
    pub fn static_aabb_count(&self) -> usize {
        self.statics_aabb_index.values().map(|v| v.len()).sum()
    }

    /// Workstream C: candidate statics for a swept-sphere query
    /// starting at `pose`. Returns entries for the pose's containing
    /// landblock plus the immediate neighbours (Holtburg's 3x3 ring is
    /// always loaded but the camera might sweep across an LB boundary
    /// at the edge). Returns by value to dodge per-cell borrows —
    /// statics fan-in is small (Holtburg's central LB has ~70 statics)
    /// so the clone cost is negligible.
    pub fn statics_aabbs_near_pose(&self, pose: &WorldPosition) -> Vec<StaticAabbEntry> {
        let lb_high = pose.landblock_id.0 & 0xFFFF_0000;
        let lb_x = ((lb_high >> 24) & 0xFF) as i32;
        let lb_y = ((lb_high >> 16) & 0xFF) as i32;
        let mut out: Vec<StaticAabbEntry> = Vec::new();
        for dx in -1i32..=1 {
            for dy in -1i32..=1 {
                let nx = lb_x + dx;
                let ny = lb_y + dy;
                if !(0..256).contains(&nx) || !(0..256).contains(&ny) {
                    continue;
                }
                let key = ((nx as u32) << 24) | ((ny as u32) << 16);
                if let Some(entries) = self.statics_aabb_index.get(&key) {
                    out.extend_from_slice(entries);
                }
            }
        }
        out
    }

    /// Workstream C: sweep a sphere of `radius` along `delta` against
    /// statics near `pose`, returning the earliest hit. Mirrors
    /// `sweep_sphere_against_buildings` but returns a `GenericSweptHit`
    /// (statics don't carry per-part / door state — no need for the
    /// `BuildingAabbEntry` reference).
    pub fn sweep_sphere_against_statics(
        &self,
        pose: &WorldPosition,
        delta: Vector3,
        radius: f32,
    ) -> Option<crate::spatial::GenericSweptHit> {
        crate::spatial::sweep_sphere_against_static_aabbs(
            &self.statics_aabbs_near_pose(pose),
            pose,
            delta,
            radius,
        )
    }

    /// B4 Tier-2 (2026-06-09): register a precise physics BSP for one
    /// outdoor static placement under `landblock_high`. Drained from the
    /// wasm bundle's `STATIC_BSP_PENDING` pile each TickMovement, the same
    /// cadence as the static-AABB drain. Append-only; the per-landblock
    /// clear on unload keeps it bounded.
    pub fn insert_static_physics_bsp(&mut self, landblock_high: u32, bsp: CellPhysicsBsp) {
        self.bump_collision_rev();
        Arc::make_mut(&mut self.statics_physics_bsp)
            .entry(continent_landblock_key(landblock_high))
            .or_default()
            .push(Arc::new(bsp));
    }

    /// Collision round 3, issue 2 (F6): [`Self::insert_static_physics_bsp`]
    /// for a BUILDING's physics BSP (a LandBlockInfo building's GfxObj or
    /// Setup part), additionally remembered as a building so the faithful
    /// bridge can collide it the way retail's
    /// `CBuildingObj::find_building_collisions` does (acclient.c:719116-719129:
    /// `bldg_check = 1` around the part's BSP). The identity is the shared
    /// `Arc` (the outdoor overlap bake re-registers the same `Arc` per land
    /// cell); a `Weak` guards against address reuse after the BSP is dropped.
    pub fn insert_building_physics_bsp(&mut self, landblock_high: u32, bsp: CellPhysicsBsp) {
        self.bump_collision_rev();
        let bsp = Arc::new(bsp);
        Arc::make_mut(&mut self.building_bsps)
            .insert(Arc::as_ptr(&bsp) as usize, Arc::downgrade(&bsp));
        Arc::make_mut(&mut self.statics_physics_bsp)
            .entry(continent_landblock_key(landblock_high))
            .or_default()
            .push(bsp);
    }

    /// Upsert a dynamic building physics collider (M1: ISO shipping containers).
    /// If `guid` already exists, its previous BSP is removed before inserting the new BSP.
    /// The BSP is registered in `building_bsps`, `statics_physics_bsp`, and computed
    /// overlapping outdoor cells in `cell_static_physics_bsp` (even if terrain is not resident,
    /// ensuring unit tests work).
    pub fn upsert_dynamic_building_bsp(
        &mut self,
        guid: u32,
        landblock_high: u32,
        bsp: CellPhysicsBsp,
    ) {
        if self.dynamic_building_bsps.contains_key(&guid) {
            self.remove_dynamic_building_bsp(guid);
        }
        self.bump_collision_rev();
        let lb_key = continent_landblock_key(landblock_high);
        let bsp = Arc::new(bsp);
        let ptr_key = Arc::as_ptr(&bsp) as usize;
        Arc::make_mut(&mut self.building_bsps).insert(ptr_key, Arc::downgrade(&bsp));
        Arc::make_mut(&mut self.statics_physics_bsp)
            .entry(lb_key)
            .or_default()
            .push(bsp.clone());

        let aabb = bsp.world_aabb();
        let is_dericost = (lb_key & 0x8000) != 0
            || bsp.origin.y >= DERICOST_Y_OFFSET
            || (!aabb.is_empty() && aabb.max.y >= DERICOST_Y_OFFSET);
        let y_offset = if is_dericost { DERICOST_Y_OFFSET } else { 0.0 };
        let continent_bit = if is_dericost { 0x8000 } else { 0 };

        let mut cell_ids = Vec::new();
        if !aabb.is_empty() {
            let min_gx = ((aabb.min.x / CELL_SIZE).floor() as i32).clamp(0, 2039);
            let max_gx = ((aabb.max.x / CELL_SIZE).floor() as i32).clamp(0, 2039);
            let min_gy = (((aabb.min.y - y_offset) / CELL_SIZE).floor() as i32).clamp(0, 2039);
            let max_gy = (((aabb.max.y - y_offset) / CELL_SIZE).floor() as i32).clamp(0, 2039);

            let mut gx = min_gx;
            while gx <= max_gx {
                let mut gy = min_gy;
                while gy <= max_gy {
                    let cell_id = lcoord_to_cellid(gx, gy) | continent_bit;
                    Arc::make_mut(&mut self.cell_static_physics_bsp)
                        .entry(cell_id)
                        .or_default()
                        .push(bsp.clone());
                    cell_ids.push(cell_id);
                    gy += 1;
                }
                gx += 1;
            }
        }
        if cell_ids.is_empty() {
            let cell_id = (lb_key | continent_bit) | 1;
            Arc::make_mut(&mut self.cell_static_physics_bsp)
                .entry(cell_id)
                .or_default()
                .push(bsp.clone());
            cell_ids.push(cell_id);
        }

        Arc::make_mut(&mut self.dynamic_building_bsps).insert(guid, (lb_key, bsp, cell_ids));
    }

    /// Remove a dynamic building physics collider by GUID.
    /// Cleans up from `dynamic_building_bsps`, `building_bsps`, `statics_physics_bsp`,
    /// and `cell_static_physics_bsp`, then calls `bump_collision_rev()`.
    /// Returns `true` if the collider was present, `false` otherwise.
    pub fn remove_dynamic_building_bsp(&mut self, guid: u32) -> bool {
        let Some((lb_high, bsp, cell_ids)) =
            Arc::make_mut(&mut self.dynamic_building_bsps).remove(&guid)
        else {
            return false;
        };
        self.bump_collision_rev();
        let ptr_key = Arc::as_ptr(&bsp) as usize;
        Arc::make_mut(&mut self.building_bsps).remove(&ptr_key);
        let statics = Arc::make_mut(&mut self.statics_physics_bsp);
        if let Some(list) = statics.get_mut(&lb_high) {
            list.retain(|item| !Arc::ptr_eq(item, &bsp));
            if list.is_empty() {
                statics.remove(&lb_high);
            }
        }
        let cell_statics = Arc::make_mut(&mut self.cell_static_physics_bsp);
        for cell_id in cell_ids {
            if let Some(list) = cell_statics.get_mut(&cell_id) {
                list.retain(|item| !Arc::ptr_eq(item, &bsp));
                if list.is_empty() {
                    cell_statics.remove(&cell_id);
                }
            }
        }
        true
    }

    /// Number of active dynamic building colliders in the scene.
    pub fn dynamic_building_bsp_count(&self) -> usize {
        self.dynamic_building_bsps.len()
    }

    /// Probe the highest walkable surface (`n.z >= FLOOR_Z`, `z <= ceiling_z + 1e-3`)
    /// across all active dynamic building BSPs (e.g. ISO container interior floors,
    /// roofs, and fold-down loading ramps) at AC global world metres `(world_x, world_y)`.
    pub fn probe_dynamic_building_surface(
        &self,
        world_x: f32,
        world_y: f32,
        ceiling_z: f32,
    ) -> Option<(f32, Vector3)> {
        if !world_x.is_finite()
            || !world_y.is_finite()
            || !ceiling_z.is_finite()
            || self.dynamic_building_bsps.is_empty()
        {
            return None;
        }
        highest_floor_in_bsps(
            self.dynamic_building_bsps.values().map(|(_, bsp, _)| bsp),
            world_x,
            world_y,
            ceiling_z,
        )
    }

    /// Resolve two-sided wall penetration against all active dynamic building BSPs
    /// (container side walls, front bulkhead, and closed rear doors), ignoring walkable
    /// floor/ramp/roof polygons (`|normal.z| >= FLOOR_Z`). Returns the cumulative
    /// world-metre pushout delta, or `None` when no wall is penetrated.
    pub fn resolve_dynamic_building_wall_pushout(
        &self,
        world_center: Vector3,
        radius: f32,
    ) -> Option<Vector3> {
        if !world_center.x.is_finite()
            || !world_center.y.is_finite()
            || !world_center.z.is_finite()
            || !radius.is_finite()
            || radius <= 0.0
            || self.dynamic_building_bsps.is_empty()
        {
            return None;
        }
        let mut pos = world_center;
        let mut total = Vector3::zero();
        for (_, bsp, _) in self.dynamic_building_bsps.values() {
            let scale = if bsp.scale > 1e-6 { bsp.scale } else { 1.0 };
            let inv = 1.0 / scale;
            let local_radius = radius * inv;
            let mut sphere = holtburger_common::Sphere {
                center: bsp.world_to_local(pos) * inv,
                radius: local_radius,
            };
            let start_local = sphere.center;
            for _ in 0..20 {
                let mut hit = false;
                for poly in bsp.polys.values() {
                    if poly.plane.normal.z.abs() >= super::FLOOR_Z {
                        continue;
                    }
                    if poly.hits_sphere(&sphere) {
                        poly.adjust_to_placement_poly(&mut sphere, None, local_radius, false, true);
                        hit = true;
                        break;
                    }
                }
                if !hit {
                    break;
                }
            }
            let local_disp = (sphere.center - start_local) * scale;
            if local_disp.length_squared() > 1e-12 {
                let world_disp = bsp.orientation.rotate_vector(local_disp);
                total = total + world_disp;
                pos = pos + world_disp;
            }
        }
        if total.length_squared() < 1e-12 {
            None
        } else {
            Some(total)
        }
    }

    /// Objects in the transition: register a SetupModel's collision
    /// primitives (setup-local, unscaled). Idempotent; replaces.
    pub fn register_setup_collision_shapes(
        &mut self,
        setup_id: u32,
        shapes: super::obj_collision::SetupCollisionShapes,
    ) {
        Arc::make_mut(&mut self.setup_collision_shapes).insert(setup_id, Arc::new(shapes));
    }

    /// A SetupModel's collision primitives, when its Setup has been parsed.
    pub fn setup_collision_shapes(
        &self,
        setup_id: u32,
    ) -> Option<Arc<super::obj_collision::SetupCollisionShapes>> {
        self.setup_collision_shapes.get(&setup_id).cloned()
    }

    /// Is `bsp` a building's physics BSP (registered through
    /// [`Self::insert_building_physics_bsp`])?
    pub fn is_building_bsp(&self, bsp: &Arc<CellPhysicsBsp>) -> bool {
        self.building_bsps
            .get(&(Arc::as_ptr(bsp) as usize))
            .and_then(std::sync::Weak::upgrade)
            .is_some_and(|known| Arc::ptr_eq(&known, bsp))
    }

    /// B4 Tier-2: drop every static physics BSP for `landblock_high`
    /// (mirror of `clear_static_aabbs_for_landblock`). Returns the removed
    /// count for diagnostic logging.
    pub fn clear_static_physics_bsps_for_landblock(&mut self, landblock_high: u32) -> usize {
        self.bump_collision_rev();
        let lb_key = continent_landblock_key(landblock_high);
        let removed = match Arc::make_mut(&mut self.statics_physics_bsp).remove(&lb_key) {
            Some(v) => v.len(),
            None => 0,
        };
        let matching_guids: Vec<u32> = self
            .dynamic_building_bsps
            .iter()
            .filter_map(|(&guid, (lb, _, _))| (*lb == lb_key).then_some(guid))
            .collect();
        if !matching_guids.is_empty() {
            let dyn_map = Arc::make_mut(&mut self.dynamic_building_bsps);
            let bldg_bsps = Arc::make_mut(&mut self.building_bsps);
            let cell_statics = Arc::make_mut(&mut self.cell_static_physics_bsp);
            for guid in matching_guids {
                if let Some((_, bsp, cell_ids)) = dyn_map.remove(&guid) {
                    let ptr_key = Arc::as_ptr(&bsp) as usize;
                    bldg_bsps.remove(&ptr_key);
                    for cell_id in cell_ids {
                        if let Some(list) = cell_statics.get_mut(&cell_id) {
                            list.retain(|item| !Arc::ptr_eq(item, &bsp));
                            if list.is_empty() {
                                cell_statics.remove(&cell_id);
                            }
                        }
                    }
                }
            }
        }
        self.prune_building_bsps();
        removed
    }

    /// Drop building-BSP identities whose BSP no longer exists anywhere.
    fn prune_building_bsps(&mut self) {
        if self.building_bsps.values().any(|w| w.strong_count() == 0) {
            Arc::make_mut(&mut self.building_bsps).retain(|_, w| w.strong_count() > 0);
        }
    }

    // =================================================================
    // DAT-01 phase 2a — baked procedural-scenery colliders.
    // =================================================================

    /// Register one landblock's baked scenery colliders. Drained from the
    /// wasm bundle's `SCENERY_COLLIDER_PENDING` each `TickMovement`, the same
    /// cadence as the static-AABB drain.
    ///
    /// APPEND semantics, like every other collision index here: a second
    /// call for the same landblock concatenates. Re-entry correctness comes
    /// from the unload purge
    /// ([`Self::clear_scenery_colliders_for_landblock`] /
    /// [`Self::clear_landblocks_collision`]) running BEFORE the insert drain,
    /// exactly as documented at the `LANDBLOCK_CLEAR_PENDING` drain site.
    /// Empty batches are dropped rather than stored so
    /// [`Self::scenery_collider_landblock_count`] means "landblocks with
    /// collidable scenery", not "landblocks we looked at".
    pub fn insert_scenery_colliders(
        &mut self,
        landblock_high: u32,
        batch: super::scenery::SceneryColliderBatch,
    ) {
        if batch.is_empty() {
            return;
        }
        self.bump_collision_rev();
        let lb = landblock_high & 0xFFFF_0000;
        let map = Arc::make_mut(&mut self.scenery_colliders);
        match map.get_mut(&lb) {
            Some(existing) => Arc::make_mut(existing).extend_from(&batch),
            None => {
                map.insert(lb, Arc::new(batch));
            }
        }
    }

    /// Drop every scenery collider for `landblock_high`. Mirror of
    /// [`Self::clear_static_aabbs_for_landblock`]; returns the removed
    /// instance count for diagnostic logging.
    pub fn clear_scenery_colliders_for_landblock(&mut self, landblock_high: u32) -> usize {
        self.bump_collision_rev();
        match Arc::make_mut(&mut self.scenery_colliders).remove(&(landblock_high & 0xFFFF_0000)) {
            Some(b) => b.len(),
            None => 0,
        }
    }

    /// Total scenery collider instances resident across all landblocks.
    pub fn scenery_collider_count(&self) -> usize {
        self.scenery_colliders.values().map(|b| b.len()).sum()
    }

    /// Number of landblocks carrying at least one scenery collider.
    pub fn scenery_collider_landblock_count(&self) -> usize {
        self.scenery_colliders.len()
    }

    /// Cumulative scenery narrow-phase contacts since scene creation
    /// (swept hits + pushouts). Diagnostics only.
    pub fn scenery_narrow_phase_hits(&self) -> u64 {
        self.scenery_narrow_hits.get()
    }

    /// PORTAL-GRAPH-SPLIT (2026-08-11): how many times the
    /// [`Self::exited_envcell_to_outdoor`] BFS overflowed
    /// [`EXIT_INDOOR_BFS_MAX_CELLS`] and stayed indoors. Expected 0; see
    /// the field doc for what a non-zero reading means.
    pub fn exit_bfs_overflow_count(&self) -> u64 {
        self.exit_bfs_overflows.get()
    }

    /// DAT-01 phase 2d/2e — record that the movement system reached the
    /// scenery arm's site this slice. Called UNCONDITIONALLY, outside the
    /// `USE_SCENERY_COLLISION` gate; see the `scenery_arm_evals` field doc
    /// for why the reachability probe must not itself be gated.
    #[inline]
    pub fn note_scenery_arm_reached(&self) {
        self.scenery_arm_evals
            .set(self.scenery_arm_evals.get().wrapping_add(1));
    }

    /// Cumulative scenery-arm site evaluations. Nonzero ⇒ the arm is on the
    /// live movement path. Diagnostics only.
    pub fn scenery_arm_eval_count(&self) -> u64 {
        self.scenery_arm_evals.get()
    }

    /// TIER-3 (2026-07-28) — record that the faithful transition bridge reached
    /// the WORLD-frame terrain contact-plane arm's site this slice. Called
    /// UNCONDITIONALLY, outside the `world_frame_terrain_plane` gate; see the
    /// `terrain_plane_frame_arm_evals` field doc.
    #[inline]
    pub fn note_terrain_plane_frame_arm_reached(&self) {
        self.terrain_plane_frame_arm_evals
            .set(self.terrain_plane_frame_arm_evals.get().wrapping_add(1));
    }

    /// Cumulative terrain-plane-frame arm site evaluations. Nonzero ⇒ the arm is
    /// on the live movement path. Diagnostics only.
    pub fn terrain_plane_frame_arm_eval_count(&self) -> u64 {
        self.terrain_plane_frame_arm_evals.get()
    }

    /// The batch resident for one landblock, if any. Exposed for tests and
    /// for `__diag`-style introspection.
    pub fn scenery_colliders_for_landblock(
        &self,
        landblock_high: u32,
    ) -> Option<&super::scenery::SceneryColliderBatch> {
        self.scenery_colliders
            .get(&(landblock_high & 0xFFFF_0000))
            .map(|b| b.as_ref())
    }

    /// DAT-01 phase 2b/2d — sweep the player's sphere of `radius` along
    /// `delta` against the baked scenery near `pose`, returning the earliest
    /// contact. The scenery twin of [`Self::sweep_sphere_against_statics`],
    /// and the same 3×3 landblock ring
    /// ([`Self::statics_aabbs_near_pose`]'s footprint) — retail's broad phase
    /// is the 24 m landcell shadow list, ours is the landblock plus its
    /// neighbours, which is strictly wider.
    ///
    /// Two-stage, exactly as designed:
    /// 1. **Broad**: the baked render-mesh AABB vs. the swept-sphere bounds.
    ///    A pine's AABB is 4.5–12.4× its trunk, so this rejects nearly
    ///    everything for a walking-speed step without touching the cylinder
    ///    columns.
    /// 2. **Narrow**: [`super::scenery::sweep_sphere_against_cylsphere`], the
    ///    `CCylSphere` port, gated by
    ///    [`super::scenery::cylsphere_collides_with_sphere`] evaluated at the
    ///    contact point — retail's `collide_with_point` is only ever entered
    ///    from a `collides_with_sphere` that already passed, so the Z-slab
    ///    veto has to be applied here or a sweep passing far above a bush
    ///    would report a wall hit (see the module test
    ///    `a_move_that_passes_over_the_top_does_not_wall_hit`).
    pub fn sweep_sphere_against_scenery(
        &self,
        pose: &WorldPosition,
        delta: Vector3,
        radius: f32,
    ) -> Option<crate::spatial::GenericSweptHit> {
        use super::scenery::{
            SceneryPrimKind, aabbs_overlap, cylsphere_z_slab_overlap,
            sweep_sphere_against_cylsphere, sweep_sphere_against_sphere, swept_sphere_bounds,
        };
        if self.scenery_colliders.is_empty() || delta.length_squared() <= 1e-10 {
            return None;
        }
        let start = pose.global_coords();
        let probe = swept_sphere_bounds(start, delta, radius);
        let lb_high = pose.landblock_id.0 & 0xFFFF_0000;
        let lb_x = ((lb_high >> 24) & 0xFF) as i32;
        let lb_y = ((lb_high >> 16) & 0xFF) as i32;
        let mut best: Option<(f32, Vector3)> = None;
        for dx in -1i32..=1 {
            for dy in -1i32..=1 {
                let nx = lb_x + dx;
                let ny = lb_y + dy;
                if !(0..256).contains(&nx) || !(0..256).contains(&ny) {
                    continue;
                }
                let key = ((nx as u32) << 24) | ((ny as u32) << 16);
                let Some(batch) = self.scenery_colliders.get(&key) else {
                    continue;
                };
                for i in 0..batch.len() {
                    if !aabbs_overlap(&probe, &batch.aabb[i]) {
                        continue;
                    }
                    let hit = match batch.kind[i] {
                        SceneryPrimKind::Cylinder => {
                            let cyl = batch.cyl_at(i);
                            let Some(hit) =
                                sweep_sphere_against_cylsphere(&cyl, start, delta, radius)
                            else {
                                continue;
                            };
                            // Z veto at the contact point. The Z HALF only —
                            // see `cylsphere_z_slab_overlap`'s doc for why
                            // re-asserting the full `collides_with_sphere`
                            // here would reject every true wall hit by the
                            // 2e-4 radsum epsilon.
                            let contact_z = start.z + delta.z * hit.t;
                            if !cylsphere_z_slab_overlap(&cyl, contact_z, radius) {
                                continue;
                            }
                            hit
                        }
                        // Rung 3. No Z veto: the sphere solve is already 3-D,
                        // so a pass above the boulder simply has no root.
                        SceneryPrimKind::Sphere => {
                            let Some(hit) = sweep_sphere_against_sphere(
                                batch.prim_origin[i],
                                batch.prim_radius[i],
                                start,
                                delta,
                                radius,
                            ) else {
                                continue;
                            };
                            hit
                        }
                    };
                    if best.is_none() || hit.t < best.unwrap().0 {
                        best = Some((hit.t, hit.normal));
                    }
                }
            }
        }
        let (t, normal) = best?;
        self.scenery_narrow_hits
            .set(self.scenery_narrow_hits.get().wrapping_add(1));
        Some(crate::spatial::GenericSweptHit {
            t,
            point: Vector3::new(
                start.x + delta.x * t,
                start.y + delta.y * t,
                start.z + delta.z * t,
            ),
            normal,
        })
    }

    /// DAT-01 phase 2b/2d — clamp a lateral delta against the baked scenery
    /// near `pose`: swept stop, then ONE slide iteration along the contact
    /// normal. Same shape as [`crate::spatial::clamp_delta_against_buildings`]
    /// and the statics clamp, so the caller reads identically whichever
    /// family it is clamping against.
    ///
    /// Retail resolves this inside the `CTransition` state machine
    /// (`CCylSphere::slide_sphere`, `acclient.c:361957`); we deliberately do
    /// not reimplement that machine here — the ported piece is the geometry
    /// and the time of impact, and stop-and-slide is the resolution every
    /// other collision family in this client already uses.
    ///
    /// Returns `delta` unchanged when nothing is hit, so a caller can apply
    /// `clamped - delta` as a pure correction.
    pub fn clamp_delta_against_scenery(
        &self,
        pose: &WorldPosition,
        delta: Vector3,
        radius: f32,
    ) -> Vector3 {
        if delta.length_squared() <= 1e-10 {
            return delta;
        }
        let Some(hit) = self.sweep_sphere_against_scenery(pose, delta, radius) else {
            return delta;
        };
        const BACKOFF: f32 = 1e-3;
        let safe_t = (hit.t - BACKOFF / delta.length().max(1e-6)).max(0.0);
        let stopped = delta * safe_t;
        let remaining = delta * (1.0 - safe_t);
        let into_normal = remaining.dot(&hit.normal);
        let slide = remaining - hit.normal * into_normal;
        if slide.length_squared() <= 1e-10 {
            return stopped;
        }
        let slide_pose = WorldPosition {
            landblock_id: pose.landblock_id,
            coords: Vector3::new(
                pose.coords.x + stopped.x,
                pose.coords.y + stopped.y,
                pose.coords.z + stopped.z,
            ),
            rotation: pose.rotation,
        };
        let slide_clamped = match self.sweep_sphere_against_scenery(&slide_pose, slide, radius) {
            Some(h) => slide * (h.t - BACKOFF / slide.length().max(1e-6)).max(0.0),
            None => slide,
        };
        stopped + slide_clamped
    }

    /// DAT-01 phase 2b/2d — depenetrate the player's two-sphere cylinder out
    /// of any baked scenery cylinder it is already inside at `pose`. The
    /// scenery twin of [`Self::resolve_static_bsp_pushout`], down to the
    /// running-centres detail (each resolved push advances the working
    /// centres so a capsule wedged between two trunks converges) and the
    /// lateral-only contract (Z is left to the floor snap).
    ///
    /// `world_sphere_centers` are GLOBAL-metre centres; `num_sphere` is ACE's
    /// `NumSphere` (2 for the player). Returns the NET world displacement, or
    /// `None` when nothing overlapped.
    pub fn resolve_scenery_pushout(
        &self,
        pose: &WorldPosition,
        world_sphere_centers: &[Vector3],
        radius: f32,
        num_sphere: u8,
    ) -> Option<Vector3> {
        use super::scenery::{
            SceneryPrimKind, aabbs_overlap, cylsphere_pushout_xy, sphere_pushout_xy,
            swept_sphere_bounds,
        };
        if self.scenery_colliders.is_empty() {
            return None;
        }
        let n = (num_sphere as usize).min(2).min(world_sphere_centers.len());
        if n == 0 {
            return None;
        }
        const SKIN: f32 = 1e-3;
        let lb_high = pose.landblock_id.0 & 0xFFFF_0000;
        let lb_x = ((lb_high >> 24) & 0xFF) as i32;
        let lb_y = ((lb_high >> 16) & 0xFF) as i32;
        let mut centers = [Vector3::zero(); 2];
        centers[..n].copy_from_slice(&world_sphere_centers[..n]);
        // Broad-phase probe box: the capsule's own bounds, from the lowest
        // sphere centre to the highest, inflated by the radius. UNLIKE the
        // swept path this function has no delta to early-out on, so it runs on
        // EVERY movement slice once any scenery is resident — including while
        // standing still. Without this reject it would test all ~46 rows per
        // landblock x 9 ring landblocks x 2 spheres per slice; with it, a
        // player not standing in foliage rejects on one AABB compare per row.
        let mut probe = Aabb::empty();
        for c in centers.iter().take(n) {
            probe.expand_to_include_point(*c);
        }
        // +2 m slack (the same figure the entity prefilter uses) because the
        // running centres ADVANCE as each push resolves — a deep penetration
        // can walk them out by up to a radsum before the loop ends, and the
        // probe is computed once.
        let probe = swept_sphere_bounds(probe.min, probe.max - probe.min, radius + 2.0);
        let mut total = Vector3::zero();
        for dx in -1i32..=1 {
            for dy in -1i32..=1 {
                let nx = lb_x + dx;
                let ny = lb_y + dy;
                if !(0..256).contains(&nx) || !(0..256).contains(&ny) {
                    continue;
                }
                let key = ((nx as u32) << 24) | ((ny as u32) << 16);
                let Some(batch) = self.scenery_colliders.get(&key) else {
                    continue;
                };
                for i in 0..batch.len() {
                    if !aabbs_overlap(&probe, &batch.aabb[i]) {
                        continue;
                    }
                    for j in 0..n {
                        let push = match batch.kind[i] {
                            SceneryPrimKind::Cylinder => {
                                cylsphere_pushout_xy(&batch.cyl_at(i), centers[j], radius, SKIN)
                            }
                            SceneryPrimKind::Sphere => sphere_pushout_xy(
                                batch.prim_origin[i],
                                batch.prim_radius[i],
                                centers[j],
                                radius,
                                SKIN,
                            ),
                        };
                        if let Some(push) = push {
                            total = total + push;
                            for c in centers.iter_mut().take(n) {
                                *c = *c + push;
                            }
                        }
                    }
                }
            }
        }
        if total.length_squared() < 1e-12 {
            None
        } else {
            self.scenery_narrow_hits
                .set(self.scenery_narrow_hits.get().wrapping_add(1));
            Some(total)
        }
    }

    /// R-12/A11-F2 (net-fixwave P5, 2026-07-10): batched multi-landblock
    /// collision clear — semantically identical to calling
    /// `clear_cells_for_landblock` + `clear_building_aabbs_for_landblock` +
    /// `clear_static_aabbs_for_landblock` +
    /// `clear_static_physics_bsps_for_landblock` +
    /// `clear_scenery_colliders_for_landblock` (DAT-01 phase 2a) once per
    /// landblock, but
    /// each Arc-wrapped table is `Arc::make_mut`ed and retain-scanned ONCE
    /// for the whole batch. The per-LB forms pay one COW deep-clone per
    /// mutated table per drain while the `collision_scene` snapshot
    /// shares the Arc (refreshed ≤ every 100 ms) plus one full
    /// retain pass per LB — a sealed-dungeon purge draining N landblocks
    /// in one tick paid N scans where one suffices. Landblock ids are
    /// masked to their high words internally. Returns
    /// `(edges_removed, cell_aabbs_removed, building_aabbs_removed,
    /// static_aabbs_removed, static_bsps_removed)` for diagnostic logging.
    pub fn clear_landblocks_collision(
        &mut self,
        landblocks: &[u32],
    ) -> (usize, usize, usize, usize, usize) {
        if landblocks.is_empty() {
            return (0, 0, 0, 0, 0);
        }
        self.bump_collision_rev();
        let lbs: HashSet<u32> = landblocks.iter().map(|lb| lb & 0xFFFF_0000).collect();
        let dyn_lbs: HashSet<u32> = landblocks
            .iter()
            .map(|lb| continent_landblock_key(*lb))
            .collect();
        let in_set = |id: u32| lbs.contains(&(id & 0xFFFF_0000));

        // Cells family (mirrors clear_cells_for_landblock).
        let mut edges_removed = 0usize;
        Arc::make_mut(&mut self.cell_portal_graph).retain(|from, edges| {
            if in_set(*from) {
                edges_removed += edges.len();
                return false;
            }
            let before = edges.len();
            edges.retain(|to| !in_set(*to));
            edges_removed += before - edges.len();
            !edges.is_empty()
        });
        // PORTAL-GRAPH-SPLIT (2026-08-11): same batch retain for the
        // walkable subset (counts stay on the union — see
        // `clear_cells_for_landblock`).
        Arc::make_mut(&mut self.cell_adjacency).retain(|from, edges| {
            if in_set(*from) {
                return false;
            }
            edges.retain(|to| !in_set(*to));
            !edges.is_empty()
        });
        let aabbs_before = self.cell_aabbs.len();
        Arc::make_mut(&mut self.cell_aabbs).retain(|cell_id, _| !in_set(*cell_id));
        let cell_aabbs_removed = aabbs_before - self.cell_aabbs.len();
        Arc::make_mut(&mut self.cell_seen_outside).retain(|cell_id, _| !in_set(*cell_id));
        // landdefs-terrain-2: EnvCell restriction ids (cell lifetime) and
        // the LandBlockInfo restriction tables (building lifetime).
        if !self.cell_restrictions.is_empty() {
            Arc::make_mut(&mut self.cell_restrictions).retain(|lb, _| !in_set(*lb));
        }
        if !self.landcell_restrictions.is_empty() {
            Arc::make_mut(&mut self.landcell_restrictions).retain(|lb, _| !in_set(*lb));
        }
        Arc::make_mut(&mut self.cell_physics_index).retain(|cell_id, _| !in_set(*cell_id));
        Arc::make_mut(&mut self.cell_physics_bsp).retain(|cell_id, _| !in_set(*cell_id));
        Arc::make_mut(&mut self.cell_static_physics_bsp)
            .retain(|cell_id, _| !dyn_lbs.contains(&continent_landblock_key(*cell_id)));
        // COL-27 (2026-07-28): same lifetime as the per-cell static table.
        Arc::make_mut(&mut self.envcell_statics_source).retain(|lb, _| !in_set(*lb));
        Arc::make_mut(&mut self.cell_membership).retain(|cell_id, _| !in_set(*cell_id));
        Arc::make_mut(&mut self.cell_portal_polygons).retain(|cell_id, _| !in_set(*cell_id));

        // Buildings family (mirrors clear_building_aabbs_for_landblock —
        // building_id.landblock_id is stored as the masked high word).
        let mut building_aabbs_removed = 0usize;
        Arc::make_mut(&mut self.building_aabb_index).retain(|_cell, entries| {
            let before = entries.len();
            entries.retain(|e| !in_set(e.building_id.landblock_id));
            building_aabbs_removed += before - entries.len();
            !entries.is_empty()
        });
        Arc::make_mut(&mut self.building_origins)
            .retain(|building_id, _| !in_set(building_id.landblock_id));
        {
            let idx = Arc::make_mut(&mut self.building_physics_index);
            for lb in &lbs {
                idx.remove(lb);
            }
        }
        // Collision F1: the building portal lists (same lifetime).
        if !self.building_portal_landblocks.is_empty() {
            Arc::make_mut(&mut self.building_transit_cells).retain(|cell, _| !in_set(*cell));
            Arc::make_mut(&mut self.building_portal_landblocks).retain(|lb| !in_set(*lb));
        }

        // Statics family (keyed directly by landblock high word).
        let mut static_aabbs_removed = 0usize;
        {
            let idx = Arc::make_mut(&mut self.statics_aabb_index);
            for lb in &lbs {
                if let Some(v) = idx.remove(lb) {
                    static_aabbs_removed += v.len();
                }
            }
        }
        let mut static_bsps_removed = 0usize;
        {
            let idx = Arc::make_mut(&mut self.statics_physics_bsp);
            for lb in &dyn_lbs {
                if let Some(v) = idx.remove(lb) {
                    static_bsps_removed += v.len();
                }
            }
        }
        let matching_guids: Vec<u32> = self
            .dynamic_building_bsps
            .iter()
            .filter_map(|(&guid, (lb, _, _))| dyn_lbs.contains(lb).then_some(guid))
            .collect();
        if !matching_guids.is_empty() {
            let dyn_map = Arc::make_mut(&mut self.dynamic_building_bsps);
            let bldg_bsps = Arc::make_mut(&mut self.building_bsps);
            let cell_statics = Arc::make_mut(&mut self.cell_static_physics_bsp);
            for guid in matching_guids {
                if let Some((_, bsp, cell_ids)) = dyn_map.remove(&guid) {
                    let ptr_key = Arc::as_ptr(&bsp) as usize;
                    bldg_bsps.remove(&ptr_key);
                    for cell_id in cell_ids {
                        if let Some(list) = cell_statics.get_mut(&cell_id) {
                            list.retain(|item| !Arc::ptr_eq(item, &bsp));
                            if list.is_empty() {
                                cell_statics.remove(&cell_id);
                            }
                        }
                    }
                }
            }
        }
        self.prune_building_bsps();

        // DAT-01 phase 2a (2026-07-27): the SCENERY family. Wired here and
        // not only into the per-LB form because this batched path is the ONE
        // the live drain calls (`lib.rs` LANDBLOCK_CLEAR_PENDING). Missing it
        // is the documented double-registration failure mode: the insert is
        // append-only, so an evict + re-enter without this purge leaves two
        // cylinders per tree and the count climbs on every LRU cycle. Not in
        // the return tuple — five call sites read it positionally and the
        // scenery count is available via `scenery_collider_count()`.
        if !self.scenery_colliders.is_empty() {
            let idx = Arc::make_mut(&mut self.scenery_colliders);
            for lb in &lbs {
                idx.remove(lb);
            }
        }
        // spawnz: the buildings and statics just dropped are no longer floors a
        // remote settle may trust; the re-populate re-marks them.
        self.landblock_collision_parts.retain(|lb, _| !dyn_lbs.contains(lb));

        (
            edges_removed,
            cell_aabbs_removed,
            building_aabbs_removed,
            static_aabbs_removed,
            static_bsps_removed,
        )
    }

    /// B4 Tier-2: total registered static physics-BSP count. Diagnostic.
    pub fn static_physics_bsp_count(&self) -> usize {
        self.statics_physics_bsp.values().map(|v| v.len()).sum()
    }

    /// B4 Tier-2 (2026-06-09): push the player's two-sphere cylinder OUT
    /// of any outdoor static's precise physics BSP near `pose`. Iterates
    /// the pose landblock + its 3x3 neighbour ring (matching
    /// `statics_aabbs_near_pose`) and runs ACE `BSPTree.placement_insert`
    /// (`placement_insert_bsp`) per static; an `Adjusted` result
    /// contributes its WORLD-space displacement, and the running centers
    /// advance so the next static sees the resolved position (handles a
    /// capsule wedged between two trunks). Returns the NET world
    /// displacement, or `None` when nothing adjusted (no BSP near, or the
    /// capsule is already clear) so the caller leaves the delta untouched.
    ///
    /// `world_sphere_centers` are GLOBAL-meter centers (same frame
    /// `cell_physics_bsp_placement` takes); `radius` the cylinder radius;
    /// `num_sphere` ACE's NumSphere (2 for the player). Push-out only — the
    /// swept time-of-collision stop (`BSPTree.find_collisions`) is the
    /// deferred Tier-2 follow-on, so this resolves penetration rather than
    /// stopping a fast move at the surface.
    pub fn resolve_static_bsp_pushout(
        &self,
        pose: &WorldPosition,
        world_sphere_centers: &[Vector3],
        radius: f32,
        num_sphere: u8,
    ) -> Option<Vector3> {
        let lb_key = continent_landblock_key(pose.landblock_id.0);
        let lb_x = ((lb_key >> 24) & 0xFF) as i32;
        let lb_y = ((lb_key >> 16) & 0xFF) as i32;
        let continent_bit = lb_key & 0x8000;
        let n = (num_sphere as usize).min(2).min(world_sphere_centers.len());
        if n == 0 {
            return None;
        }
        // Running world-space centers, advanced after each adjust.
        let mut centers = [Vector3::zero(); 2];
        centers[..n].copy_from_slice(&world_sphere_centers[..n]);
        let mut total = Vector3::zero();
        for dx in -1i32..=1 {
            for dy in -1i32..=1 {
                let nx = lb_x + dx;
                let ny = lb_y + dy;
                if !(0..256).contains(&nx) || !(0..256).contains(&ny) {
                    continue;
                }
                let key = ((nx as u32) << 24) | ((ny as u32) << 16) | continent_bit;
                let Some(bsps) = self.statics_physics_bsp.get(&key) else {
                    continue;
                };
                for bsp in bsps {
                    let mut local = [holtburger_common::Sphere {
                        center: Vector3::zero(),
                        radius: 0.0,
                    }; 2];
                    for i in 0..n {
                        local[i] = holtburger_common::Sphere {
                            center: bsp.world_to_local(centers[i]),
                            radius,
                        };
                    }
                    let probe =
                        bsp.tree.placement_insert_bsp(&local, num_sphere, true, &bsp.polys);
                    if let holtburger_dat::physics::PlacementState::Adjusted = probe.state {
                        let world_disp =
                            bsp.orientation.rotate_vector(probe.local_displacement);
                        total = total + world_disp;
                        for c in centers.iter_mut().take(n) {
                            *c = *c + world_disp;
                        }
                    }
                }
            }
        }
        if total.length_squared() < 1e-12 {
            None
        } else {
            Some(total)
        }
    }

    /// Workstream C: sweep a sphere from `start` to `end` (world-space
    /// metres) against the cell-physics triangles of the cells in
    /// `cell_ids`. Used by the camera collision path to clip against
    /// indoor walls without snapping the camera to the player's exact
    /// cell — the camera ray crosses multiple cells in a dungeon
    /// corridor, so callers pass the BFS render set (depth=1).
    /// Returns the earliest hit across all cells, or `None` for a
    /// clean miss / no cells with cached triangles.
    pub fn sweep_sphere_against_cell_mesh(
        &self,
        cell_ids: &[u32],
        start: Vector3,
        end: Vector3,
        radius: f32,
    ) -> Option<crate::spatial::GenericSweptHit> {
        // A dungeon render set can contain nearly a hundred rooms.
        // Reject whole rooms before visiting their triangle arrays.
        let mut segment = Aabb::new(start, start);
        segment.expand_to_include_point(end);
        let swept = segment.inflate(radius);
        let mut best: Option<crate::spatial::GenericSweptHit> = None;
        for &cell_id in cell_ids {
            let Some(mesh) = self.cell_physics_index.get(&cell_id) else { continue };
            if !aabbs_overlap(&swept, &mesh.bounds) {
                continue;
            }
            if let Some(hit) = crate::spatial::sweep_sphere_against_triangles(
                &mesh.triangles, start, end, radius,
            ) && (best.is_none() || hit.t < best.unwrap().t)
            {
                if hit.t == 0.0 {
                    return Some(hit);
                }
                best = Some(hit);
            }
        }
        best
    }

    /// CAM-STAB (2026-08-04): sweep a sphere from `start` to `end` against the
    /// EnvCell **stab-list statics** ([`Self::cell_static_physics_bsp`]) of the
    /// cells in `cell_ids` — the indoor twin of
    /// [`Self::sweep_sphere_against_cell_mesh`], which only ever tests the cell
    /// ENVIRONMENT (walls/floor/ceiling; see the `cell_static_physics_bsp`
    /// field doc: "a cell's statics are NOT baked into it").
    ///
    /// WHY: retail's camera is a real physics transit — `SmartBox::update_viewer`
    /// (acclient.c:144991) builds a `CTransition` with `init_object(player, 92)`
    /// (`IsViewer|PathClipped|FreeRotate|PerfectClip`) + `init_sphere(1,
    /// &viewer_sphere, 1.0)` and calls `find_valid_position`, so the viewer runs
    /// the SAME `CObjCell::find_obj_collisions` (:347142) sweep over the cell's
    /// shadow-object list that a mover does. The only thing it skips is
    /// creatures (`CPhysicsObj::FindObjCollisions` :316195-316198 —
    /// `if (object_info.state & 4 /* IsViewer */ && weenie->IsCreature())
    /// return 1;`, ACE `PhysicsObj.cs:388`). So retail's camera DOES collide
    /// with a dungeon room's furniture / dressing screens / doors; ours did not.
    ///
    /// Each static is a [`CellPhysicsBsp`] whose resolved polygons are
    /// OBJECT-LOCAL, so the segment is transformed into the static's frame
    /// (`world_to_local`, then `* 1/scale` exactly like
    /// `SPHEREPATH::cache_localspace_sphere` acclient.c / `spherepath_methods.rs`
    /// :465-474) rather than lifting every vertex to world — the sweep is
    /// per-frame and a stab list re-transformed per frame would be the
    /// expensive way round. The returned `t` is frame-invariant; the hit point
    /// and normal are lifted back to world for the caller.
    ///
    /// A static registered into several cells by the COL-27 overlap bake is
    /// tested once (dedupe by `Arc` identity).
    pub fn sweep_sphere_against_cell_statics(
        &self,
        cell_ids: &[u32],
        start: Vector3,
        end: Vector3,
        radius: f32,
    ) -> Option<crate::spatial::GenericSweptHit> {
        let mut best: Option<crate::spatial::GenericSweptHit> = None;
        let mut seen: Vec<*const CellPhysicsBsp> = Vec::new();
        let mut scratch: Vec<Triangle> = Vec::new();
        for &cell_id in cell_ids {
            for bsp in self.cell_static_physics_bsp(cell_id) {
                let key = Arc::as_ptr(bsp);
                if seen.contains(&key) {
                    continue;
                }
                seen.push(key);
                if let Some(hit) =
                    sweep_sphere_against_object_bsp(bsp, start, end, radius, &mut scratch)
                    && (best.is_none() || hit.t < best.unwrap().t)
                {
                    best = Some(hit);
                }
            }
        }
        best
    }

    /// CAM-SEAM (2026-08-02): clip a camera segment so it can never leave
    /// valid indoor cell space except through a portal to the outdoors.
    ///
    /// Retail's camera is a real physics transit (`SmartBox::update_viewer`
    /// acclient.c:144991 → `makeTransition`/`find_valid_position`), so it
    /// carries cur_cell continuity and can only change cells through
    /// portals. Our triangle sweep (`sweep_sphere_against_cell_mesh`) tests
    /// only the render-set cells' triangles and has no continuity, so the
    /// camera can slip through hairline stitch seams between EnvCells, or
    /// through building-interior walls whose shell triangles live in the
    /// (indoor-gated-off) building-mesh layer — live-observed as "camera
    /// pops outside the building / views the dungeon from outside".
    ///
    /// This walk mirrors `current_cell`'s continuity rules (point
    /// membership first, portal/PVS neighbours, then the
    /// `cell_contains_sphere` seam-gap rescue) along `start → end` at
    /// `CELL_CLIP_STEP_M` resolution:
    ///   - every sample must resolve to SOME resident cell reachable by
    ///     re-seating through the graph — a sample in the void clamps the
    ///     segment at the last valid sample (bisection-tightened);
    ///   - leaving cell space by crossing a portal polygon whose
    ///     `other_cell_id` is not an EnvCell (`u16` outside `[0x100,
    ///     0xFFFD]` — the outdoors sentinel) is a legitimate doorway exit
    ///     and stops constraining (retail lets the camera transit out of a
    ///     SeenOutside interior through the door);
    ///   - an invalid FIRST sample fails OPEN (no clamp): the head can
    ///     poke odd geometry at spawn/teleport edges, and retail's answer
    ///     there is `AdjustPosition`/player-snap, not freezing the camera.
    ///
    /// Returns `Some(t)` (parametric along `start→end`, in `[0, 1)`) only
    /// when the segment must be clamped; `None` = unconstrained.
    pub fn clip_segment_to_cell_space(
        &self,
        start_cell: u32,
        start: Vector3,
        end: Vector3,
        radius: f32,
    ) -> Option<f32> {
        const CELL_CLIP_STEP_M: f32 = 0.25;
        const MAX_STEPS: usize = 256;
        if !is_envcell_id(start_cell) {
            return None;
        }
        let delta = end - start;
        let len = delta.length();
        if !len.is_finite() || len < 1e-4 {
            return None;
        }
        let n = ((len / CELL_CLIP_STEP_M).ceil() as usize).clamp(1, MAX_STEPS);

        // Re-seat `carried` exactly like `current_cell`: bare-point owner
        // first (carried, then neighbours), then the radius-aware seam-gap
        // rescue. Returns the new carried cell, or None for "void".
        let resolve = |carried: u32, p: Vector3| -> Option<u32> {
            if self.cell_contains_point(carried, p) {
                return Some(carried);
            }
            for &nb in self.cell_portal_neighbours(carried) {
                if is_envcell_id(nb) && self.cell_contains_point(nb, p) {
                    return Some(nb);
                }
            }
            if self.cell_contains_sphere(carried, p, radius) {
                return Some(carried);
            }
            for &nb in self.cell_portal_neighbours(carried) {
                if is_envcell_id(nb) && self.cell_contains_sphere(nb, p, radius) {
                    return Some(nb);
                }
            }
            None
        };

        let mut carried = start_cell;
        // Fail-open on an invalid start sample (see doc comment).
        if resolve(carried, start).is_none() {
            return None;
        }
        let mut prev_t = 0.0f32;
        for i in 1..=n {
            let t = i as f32 / n as f32;
            let p = start + delta * t;
            match resolve(carried, p) {
                Some(cell) => {
                    carried = cell;
                    prev_t = t;
                }
                None => {
                    // Doorway exit? The sub-segment must cross a portal
                    // polygon of the carried cell that leads outdoors.
                    let p_prev = start + delta * prev_t;
                    for poly in self.cell_portal_polygons_for(carried) {
                        let low = poly.other_cell_id & 0xFFFF;
                        let leads_outdoors = !(0x100..=0xFFFD).contains(&low);
                        if leads_outdoors
                            && segment_crosses_polygon(p_prev, p, &poly.vertices, radius)
                        {
                            return None;
                        }
                    }
                    // Void exit — tighten the boundary with a short
                    // bisection between the last valid and first invalid
                    // sample, then clamp there.
                    let mut lo = prev_t;
                    let mut hi = t;
                    for _ in 0..4 {
                        let mid = 0.5 * (lo + hi);
                        if resolve(carried, start + delta * mid).is_some() {
                            lo = mid;
                        } else {
                            hi = mid;
                        }
                    }
                    return Some(lo);
                }
            }
        }
        None
    }

    /// Bug 4 (2026-10-07): the cell the CAMERA is in, i.e. retail's viewer
    /// cell.
    ///
    /// Retail picks the render path from the viewer's cell, not the
    /// player's: `SmartBox::RenderNormalMode` (acclient.c:144889) branches
    /// on `viewer.objcell_id & 0xFFFF < 0x100`, and `SmartBox::update_viewer`
    /// (acclient.c:144991) finds that cell by moving the camera sphere from
    /// the player's head to the eye as a physics transit, so the cell only
    /// changes where the sphere crosses a portal. OpenAC does the same
    /// (`PhysicsCameraCollisionProbe.SweepEye` returns the transit's
    /// `CellId` as the viewer cell). Keying the render path to the PLAYER's
    /// cell is what broke the barn door: player outside with the eye inside
    /// drew the outdoor punch from inside the room, and player inside with
    /// the eye outside sealed the doorway against the eye.
    ///
    /// We have no camera transit, so this walks the head→eye segment the
    /// JS camera clip chain already produced:
    ///   * from an EnvCell, the `clip_segment_to_cell_space` walk. Leaving
    ///     through a portal that leads outdoors puts the eye in the
    ///     landscape (or in whichever building cell then contains it); a
    ///     void exit (a wall, where that clip already stopped the camera)
    ///     keeps the last cell reached;
    ///   * from outdoors, the cell of a resident building that contains
    ///     the eye, found by flooding each nearby building's portal graph
    ///     from its entry cells, else the outdoor landcell under the eye.
    ///
    /// Returns `player_cell` unchanged when it is 0, an input is not
    /// finite, or the head is not inside the player's own EnvCell (the
    /// spawn/teleport edge `clip_segment_to_cell_space` also fails open on).
    pub fn resolve_viewer_cell(
        &self,
        player_cell: u32,
        start: Vector3,
        end: Vector3,
        radius: f32,
    ) -> u32 {
        const STEP_M: f32 = 0.25;
        const MAX_STEPS: usize = 256;
        let finite = |v: Vector3| v.x.is_finite() && v.y.is_finite() && v.z.is_finite();
        if player_cell == 0 || !finite(start) || !finite(end) {
            return player_cell;
        }
        if !is_envcell_id(player_cell) {
            return self.viewer_cell_outdoors(end).unwrap_or(player_cell);
        }
        let delta = end - start;
        let len = delta.length();
        if !len.is_finite() || len < 1e-4 {
            return player_cell;
        }
        let n = ((len / STEP_M).ceil() as usize).clamp(1, MAX_STEPS);
        // Same re-seat rules as `clip_segment_to_cell_space`.
        let resolve = |carried: u32, p: Vector3| -> Option<u32> {
            if self.cell_contains_point(carried, p) {
                return Some(carried);
            }
            for &nb in self.cell_portal_neighbours(carried) {
                if is_envcell_id(nb) && self.cell_contains_point(nb, p) {
                    return Some(nb);
                }
            }
            if self.cell_contains_sphere(carried, p, radius) {
                return Some(carried);
            }
            for &nb in self.cell_portal_neighbours(carried) {
                if is_envcell_id(nb) && self.cell_contains_sphere(nb, p, radius) {
                    return Some(nb);
                }
            }
            None
        };
        let mut carried = player_cell;
        if resolve(carried, start).is_none() {
            return player_cell;
        }
        let mut prev_t = 0.0f32;
        for i in 1..=n {
            let t = i as f32 / n as f32;
            let p = start + delta * t;
            match resolve(carried, p) {
                Some(cell) => {
                    carried = cell;
                    prev_t = t;
                }
                None => {
                    let p_prev = start + delta * prev_t;
                    for poly in self.cell_portal_polygons_for(carried) {
                        let low = poly.other_cell_id & 0xFFFF;
                        let leads_outdoors = !(0x100..=0xFFFD).contains(&low);
                        if leads_outdoors
                            && segment_crosses_polygon(p_prev, p, &poly.vertices, radius)
                        {
                            return self.viewer_cell_outdoors(end).unwrap_or(carried);
                        }
                    }
                    return carried;
                }
            }
        }
        carried
    }

    /// Bug 4 helper for [`Self::resolve_viewer_cell`]: the cell an eye at
    /// `global` occupies when it is not inside the player's own building.
    /// Buildings are found the way retail enters them from outdoors
    /// (`CBuildingObj::find_building_transit_cells`, acclient.c:719068): the
    /// entry cells behind the building portals registered on the landcells
    /// around the point, here the 3×3 block centred on it so a building
    /// whose origin sits on a neighbouring landcell is still found. Each
    /// building's own portal graph is then flooded (same landblock only,
    /// bounded) for the cell that contains the point. No containing cell →
    /// the outdoor landcell under the point. `None` off the world grid.
    fn viewer_cell_outdoors(&self, global: Vector3) -> Option<u32> {
        const MAX_FLOOD: usize = 128;
        let gx = (global.x / CELL_SIZE).floor() as i32;
        let gy = (global.y / CELL_SIZE).floor() as i32;
        if !(0..2040).contains(&gx) || !(0..2040).contains(&gy) {
            return None;
        }
        let mut todo: Vec<u32> = Vec::new();
        for dx in -1..=1 {
            for dy in -1..=1 {
                let (x, y) = (gx + dx, gy + dy);
                if !(0..2040).contains(&x) || !(0..2040).contains(&y) {
                    continue;
                }
                for &env in self.building_transit_cells(lcoord_to_cellid(x, y)) {
                    if !todo.contains(&env) {
                        todo.push(env);
                    }
                }
            }
        }
        let mut i = 0;
        while i < todo.len() && i < MAX_FLOOD {
            let cell = todo[i];
            i += 1;
            if self.cell_contains_point(cell, global) {
                return Some(cell);
            }
            for &nb in self.cell_portal_neighbours(cell) {
                if is_envcell_id(nb)
                    && (nb & 0xFFFF_0000) == (cell & 0xFFFF_0000)
                    && !todo.contains(&nb)
                {
                    todo.push(nb);
                }
            }
        }
        Some(lcoord_to_cellid(gx, gy))
    }

    /// Workstream C (3D camera collision, 2026-05-11): insert a
    /// world-space physics triangle for a building part into the
    /// per-landblock index. Called by the wasm bundle's
    /// `populateBuildingAabbsForLandblock` (extended in Workstream C
    /// to also extract per-part GfxObj.physics_polygons) after
    /// transforming each polygon through the building's placement
    /// frame + the part's per-part frame.
    ///
    /// Keyed by `landblock_high` (the `0xXXYY0000` form), not full
    /// cell id — building interiors don't subdivide on AC's 8x8 grid;
    /// they belong to whatever building's placement origin is in this
    /// landblock. The camera sweep collects all triangles for the
    /// landblock the player is in.
    pub fn insert_building_triangle(&mut self, landblock_high: u32, tri: Triangle) {
        Arc::make_mut(&mut self.building_physics_index)
            .entry(landblock_high)
            .or_default()
            .push(tri);
    }

    /// Workstream C: read access to the world-space building-interior
    /// triangles for `landblock_high`. Returned slice may be empty when
    /// the landblock hasn't been baked yet, or when no building in this
    /// landblock has any `physics_polygons` (e.g. early-AC content where
    /// the buildings ship with only coarse AABB collision).
    pub fn building_triangles_for_landblock(&self, landblock_high: u32) -> &[Triangle] {
        self.building_physics_index
            .get(&(landblock_high & 0xFFFF_0000))
            .map(|v| v.as_slice())
            .unwrap_or(&[])
    }

    /// Workstream C: count of landblocks with at least one indexed
    /// building-interior triangle. Diagnostic only — used by the
    /// recv-loop drain logger to confirm the populator wired up. Mirrors
    /// `cell_physics_count`'s shape.
    pub fn building_physics_count(&self) -> usize {
        self.building_physics_index.len()
    }

    /// Workstream C: total triangle count across all loaded landblocks
    /// in `building_physics_index`. Used by the wasm-side drain log to
    /// report Holtburg town hall's per-part triangulated wall count.
    pub fn building_triangles_total(&self) -> usize {
        self.building_physics_index.values().map(|v| v.len()).sum()
    }

    /// Workstream C: sweep a sphere of `radius` from `start` to `end`
    /// against the building-interior triangles of the landblock at
    /// `landblock_high`. Mirrors `sweep_sphere_against_cell_mesh` but
    /// targets the building-physics index instead of the cell-physics
    /// one. Returns `None` for a clean miss / no triangles loaded.
    ///
    /// The camera path uses this when the player is inside (or near)
    /// a Holtburg building — town hall interior rooms, multi-storey
    /// merchant shops, etc. — to clip the follow camera against
    /// interior walls and basement walls that the building's coarse
    /// per-part AABB doesn't resolve.
    pub fn sweep_sphere_against_building_mesh(
        &self,
        landblock_high: u32,
        start: Vector3,
        end: Vector3,
        radius: f32,
    ) -> Option<crate::spatial::GenericSweptHit> {
        let tris = self.building_triangles_for_landblock(landblock_high);
        if tris.is_empty() {
            return None;
        }
        crate::spatial::sweep_sphere_against_triangles(tris, start, end, radius)
    }

    pub fn physics(&self) -> &Arc<dyn SpatialPhysics> {
        &self.physics
    }

    pub fn runtime_sampling_config(&self) -> SpatialSamplingConfig {
        self.body_store.config()
    }

    pub fn set_runtime_sampling_config(&mut self, config: SpatialSamplingConfig) {
        self.body_store.set_config(config);
    }

    pub fn runtime_body_view(&self, body_id: SpatialBodyId) -> Option<RuntimeSpatialBodyView> {
        self.body_store.runtime_body_view(body_id)
    }

    pub fn iter_runtime_body_views(&self) -> impl Iterator<Item = RuntimeSpatialBodyView> + '_ {
        self.body_store.iter_runtime_body_views()
    }

    pub fn body(&self, body_id: SpatialBodyId) -> Option<&SpatialBody> {
        self.body_store.body(body_id)
    }

    pub fn body_for_guid(&self, guid: Guid) -> Option<&SpatialBody> {
        self.body_store.body_for_guid(guid)
    }

    pub fn body_mut(&mut self, body_id: SpatialBodyId) -> Option<&mut SpatialBody> {
        self.body_store.body_mut(body_id)
    }

    pub fn register_body(&mut self, body: SpatialBody) -> Option<SpatialBody> {
        self.body_store.register_body(body)
    }

    pub fn update_body(&mut self, body: SpatialBody) -> Option<SpatialBody> {
        self.body_store.update_body(body)
    }

    pub fn remove_body(&mut self, body_id: SpatialBodyId) -> Option<SpatialBody> {
        self.body_store.remove_body(body_id)
    }

    pub fn allocate_ephemeral_body_id(&mut self) -> SpatialBodyId {
        self.body_store.allocate_ephemeral_body_id()
    }

    pub fn register_ephemeral_body(&mut self, pose: WorldPosition, now: Instant) -> SpatialBodyId {
        self.body_store.register_ephemeral_body(pose, now)
    }

    pub fn reconcile_authoritative_body(
        &mut self,
        body_id: SpatialBodyId,
        pose: WorldPosition,
        velocity: Vector3,
        omega: Vector3,
        sync: AuthoritativeBodySync,
        now: Instant,
    ) {
        self.reconcile_authoritative_body_with_remote(
            body_id, pose, velocity, omega, sync, now, None,
        );
    }

    /// A2-P2 (2026-06-12, W3+ S8): [`Self::reconcile_authoritative_body`]
    /// with the optional remote wire context. With `remote = None`, the
    /// flag off, or a non-`Entity` body this is byte-identical to the
    /// pre-P2 reconcile; otherwise the retail remote `MoveOrTeleport`
    /// lattice (acclient.c:323451-323498) decides between hard-snap,
    /// leave-untouched (`!contact`), far-snap (≥ 96 m) and
    /// `InterpolateTo` + `ConstrainTo`.
    #[allow(clippy::too_many_arguments)]
    pub fn reconcile_authoritative_body_with_remote(
        &mut self,
        body_id: SpatialBodyId,
        pose: WorldPosition,
        velocity: Vector3,
        omega: Vector3,
        sync: AuthoritativeBodySync,
        now: Instant,
        remote: Option<RemoteCorrectionCtx>,
    ) {
        let mode = match sync {
            AuthoritativeBodySync::Snapshot => SpatialSampleMode::AuthoritativeOnly,
            // ForceBlip shares Reset's suspend-then-recover shape (the
            // next accepted echo un-suspends via the Snapshot arm); the
            // leash-mode difference is heading/constraint/velocity below.
            AuthoritativeBodySync::Reset | AuthoritativeBodySync::ForceBlip => {
                SpatialSampleMode::Suspended
            }
        };

        let mut body = self.body_store.remove_body(body_id);
        let body_existed = body.is_some();
        let mut body = body
            .take()
            .unwrap_or_else(|| SpatialBody::new(body_id, pose, now));

        // Cell-continuity guard (NavAtlas outdoor-login objCellId=0 fix,
        // 2026-07-19): the preserve gate keeps the smoothly-predicted x/y/z
        // during active simulation, but the working pose's `landblock_id` is
        // the discrete cell id (retail carries this as `CPhysicsObj::cur_cell`,
        // continuously maintained by `insert_into_cell` / `find_cell_list` and
        // NEVER frozen — acclient.c:311632/:313300). If the working pose was
        // seeded/left with a NULL landblock (a pos-less login seed —
        // `data.pos.unwrap_or_default()` at lib.rs:27504 / the ObjectCreate
        // `None` branch), preserving it strands `objCellId` at 0 forever:
        // every routine `Snapshot` echo is gated away here, and the outdoor
        // local re-derivation (`rebucket_outdoor_landblock` /
        // `normalize_outdoor_cell`) is a no-op on a NULL landblock
        // (position.rs:132/:90). An INDOOR/teleport arrival escapes because it
        // routes through `Reset`/`ForceBlip` (the non-preserve snap below) — the
        // exact asymmetry the outdoor-login bug shows. A NULL working landblock
        // is never a legitimate pose to preserve, so fall through to the
        // authoritative snap (`body.pose = pose`) which adopts the server cell.
        // This only changes behaviour when the working landblock is NULL (the
        // bug condition); normal play always has a valid cell, so the
        // academy-rubberband preserve path is untouched.
        let preserve_local_runtime_pose = matches!(body_id, SpatialBodyId::LocalPlayer(_))
            && matches!(sync, AuthoritativeBodySync::Snapshot)
            && body.pose.landblock_id != Guid::NULL
            && matches!(
                body.sampling.mode,
                SpatialSampleMode::SimulatingMotionState | SpatialSampleMode::SimulatingVelocity
            );

        // D7 (remote motion): the pose the previous reconcile applied — a
        // ctx-less remote reconcile that carries the SAME wire pose is a
        // non-position update (VectorUpdate) and must not relocate.
        let prior_authoritative_pose = body.authoritative_pose;
        body.authoritative_pose = Some(pose);
        body.velocity = velocity;
        body.omega = omega;
        body.motion_state = None;
        body.sampling.last_authoritative_update = now;
        body.sampling.last_derived_at = now;
        if preserve_local_runtime_pose {
            // Physics deep-dive 2026-06-01 (gap 4): the local player is
            // mid-simulation and the server force-positioned us. Rather
            // than fully preserve the (possibly drifted) integrator
            // working pose — which left the next heartbeat re-asserting
            // the drift forever — pull `body.pose` toward the forced
            // pose by a capped per-tick correction so the rubberband
            // converges over a few heartbeats. The sampling mode stays
            // on the simulating value so the integrator keeps driving;
            // only the working origin is nudged. (Far-enough corrections
            // still hard-blip; see `constrain_local_pose_toward`.)
            if self.local_retail_leash {
                // Physics-parity 2026-07-03 (dossier A F14 / B row 58) —
                // the retail `HandleReceivedPosition` ROUTINE arm
                // (acclient.c:145209-145218): `ConstrainTo` the event
                // position on EVERY accepted echo (the leash re-arms and
                // re-seeds each time and stays armed between echoes);
                // `InterpolateTo` ONLY when the command interpreter is
                // server-controlled AND the player has contact — retail
                // never interp-pulls an autonomous walking player toward
                // its own echoes (the reconcile-oscillation source the
                // JS predictedPlayerPos layer papered over).
                let indoor = pose.is_indoors();
                let leash_start = if indoor {
                    CONSTRAINT_LEASH_INDOOR_M
                } else {
                    CONSTRAINT_LEASH_OUTDOOR_M
                };
                let leash_max = if indoor {
                    CONSTRAINT_MAX_INDOOR_M
                } else {
                    CONSTRAINT_MAX_OUTDOOR_M
                };
                let distance = body.pose.distance_to(&pose);
                body.position_manager.set_retail_leash(true);
                body.position_manager
                    .remote_constrain_to(distance, leash_start, leash_max);
                // `Unknown` (pre-solve) counts as contact, the remote
                // lane's S8 OPEN Q6 convention.
                let has_contact = body.contact.grounded().unwrap_or(true);
                crate::leash_echo_diag::record_echo(self.local_server_controlled);
                // Bug-A leash echo gate (2026-07-03): retail gates this
                // pull on `UsePositionFromServer()` — vtable slot 8
                // (0x803cc0+0x60 = 0x803d20, call site acclient.c:145213)
                // = `autonomy_level != 2` (:717529) — NOT on
                // `controlled_by_server` (ctor-pinned TRUE, 0x6b3e46).
                // Pre-gate we used the control mirror, so every
                // vanilla-ACE TurnTo window (targeted casting) let the
                // leash consume our own ~20 Hz broadcast echoes and drag
                // the runtime body to ACE's anchored, z-offset cast
                // position — the 4-7 m snapback. Autonomy pinned 2
                // (ADJ-6) ⇒ gated arm never echo-pulls; teleport/force
                // corrections ride the Reset/ForceBlip arms untouched.
                let echo_pull_allowed = if self.leash_echo_gate {
                    self.local_use_position_from_server
                } else {
                    self.local_server_controlled
                };
                if self.leash_echo_gate && self.local_server_controlled && has_contact
                    && !echo_pull_allowed
                {
                    // The legacy arm would have pulled here; the gate
                    // suppressed it (round-3 "goes quiet" evidence).
                    crate::leash_echo_diag::record_gated(distance);
                }
                if echo_pull_allowed && has_contact {
                    let blip = if indoor {
                        BLIP_SNAP_DISTANCE_INDOOR_M
                    } else {
                        BLIP_SNAP_DISTANCE_OUTDOOR_M
                    };
                    // `keep_heading = true` — RESOLVED 2026-07-03: the
                    // routine arm's `vfptr[15]` is `GetAutonomyLevel`
                    // (vtable 0x803cc0 + 0xB4 = 0x803d74, binja dump),
                    // so retail keeps heading iff autonomy != 0; pinned
                    // autonomy 2 (ADJ-6) ⇒ `true` is exact. A
                    // beyond-blip target QUEUES with
                    // `node_fail_counter = 4` and the next drain blips
                    // it (acclient.c:389140-389172) — no scene-side
                    // `stop()` pre-gate in leash mode.
                    crate::leash_echo_diag::record_pull(distance);
                    body.position_manager
                        .remote_interpolate_to(body.pose, pose, true, blip);
                }
            } else if USE_RETAIL_INTERPOLATE {
                // Opt-in faithful path: install the retail
                // `ConstrainTo` + `InterpolateTo` managers and let the
                // per-frame integrator ease `body.pose` toward the forced
                // pose (see `step_force_position_interpolation`). Only
                // install for a sub-blip gap — beyond the autonomy-blip
                // radius this is a routine far broadcast / teleport-class
                // correction (the academy-rubberband invariant), so we
                // leave the working pose untouched and clear any pending
                // interpolation.
                let indoor = pose.is_indoors();
                let blip = if indoor {
                    BLIP_SNAP_DISTANCE_INDOOR_M
                } else {
                    BLIP_SNAP_DISTANCE_OUTDOOR_M
                };
                let leash_start = if indoor {
                    CONSTRAINT_LEASH_INDOOR_M
                } else {
                    CONSTRAINT_LEASH_OUTDOOR_M
                };
                let leash_max = if indoor {
                    CONSTRAINT_MAX_INDOOR_M
                } else {
                    CONSTRAINT_MAX_OUTDOOR_M
                };
                let distance = body.pose.distance_to(&pose);
                if distance > blip {
                    body.position_manager.stop();
                } else {
                    // `keep_heading = true`: the integrator owns heading
                    // and the forced rotation is recorded in
                    // `authoritative_pose` above. `start = leash`
                    // (`GetStartConstraintDistance` = 10 outdoor / 5
                    // indoor), `max = leash_max`
                    // (`GetMaxConstraintDistance` = 50 outdoor / 20 indoor)
                    // for the player. The `if distance > blip` gate above
                    // still uses the autonomy-blip radius (100/25) — that
                    // is the academy-rubberband cutoff, NOT the leash cap.
                    body.position_manager.install_force_position(
                        body.pose, pose, leash_start, leash_max, true,
                    );
                }
            } else if USE_LOCAL_FORCE_POSITION_CONSTRAINT {
                body.pose = constrain_local_pose_toward(body.pose, pose);
            }
        } else if self.remote_interp_enabled && matches!(body_id, SpatialBodyId::Entity(_)) {
            // A2-P2 (2026-06-12, W3+ S8): the retail remote
            // `MoveOrTeleport` lattice (acclient.c:323451-323498). The
            // flag-off path is the `else` arm below, byte-identical.
            // `sampling.mode` is written in every arm (the manager
            // mutates `body.pose` directly, like the local path; the
            // solver's projection-basis law, tick_spine.rs, is
            // untouched).
            if let Some(ctx) = remote {
                if let Some(contact) = ctx.contact {
                    body.last_wire_contact = Some(contact);
                }
                // motion-remote-3 (`?remoteLeash`): every arm that returns
                // 1 from `MoveOrTeleport` re-arms the leash on the object's
                // own post-move position (acclient.c:145223-145227) — hard
                // set, far snap and InterpolateTo, its ≤0.05 m stop
                // included; `!contact` returns 0 and does not.
                let leash = remote_leash_enabled();
                let teleport_advanced = matches!(sync, AuthoritativeBodySync::Reset);
                if teleport_advanced || !body_existed {
                    // Teleport-stamp advance / no resolved prior pose →
                    // hard set (acclient.c:323469-323478).
                    body.position_manager.stop();
                    body.pose = pose;
                    body.sampling.mode = mode;
                    if leash {
                        rearm_remote_leash(&mut body);
                    }
                    // A hard set places the object; any arc it was flying
                    // is over (D7).
                    if let SpatialBodyId::Entity(guid) = body_id {
                        end_remote_arc(&mut body, guid, &mut self.remote_airborne_changes);
                        body.remote_velocity = Vector3::zero();
                    }
                    // spawnz: placed — it may float unless the server says
                    // it stands on something (`IS_GROUNDED`).
                    body.remote_settle_pending = ctx.contact != Some(true);
                    // Export the hard set as a managed row (OpenAC
                    // comparison 2026-10-04, remote motion D4): JS ignores
                    // wire positions while a body is wasm-driven, so an
                    // unexported snap — ACE's teleport-stamped position at a
                    // monster's first melee swing — was simply lost and the
                    // mob kept swinging from its lagged interp spot.
                    // (Only for an EXISTING body: a first seed is the spawn,
                    // which the renderer places itself.)
                    if body_existed && let SpatialBodyId::Entity(guid) = body_id {
                        self.remote_stepped_poses.insert(guid, pose);
                    }
                } else if ctx.contact == Some(false) {
                    // `!contact` → return 0: working pose untouched, no
                    // constrain; entity bookkeeping (authoritative_pose,
                    // velocity, omega) already updated above
                    // (acclient.c:323480-323481).
                    body.sampling.mode = mode;
                } else {
                    let player_dist = ctx
                        .player_pose
                        .map(|player| body.pose.distance_to(&player))
                        .unwrap_or(f32::INFINITY);
                    if player_dist >= REMOTE_INTERP_PLAYER_RADIUS_M {
                        // Far object: StopInterpolating + SetPositionSimple
                        // (acclient.c:323483-323489); `None` player → snap.
                        body.position_manager.stop();
                        body.pose = pose;
                        body.sampling.mode = mode;
                        if leash {
                            rearm_remote_leash(&mut body);
                        }
                        if let SpatialBodyId::Entity(guid) = body_id {
                            end_remote_arc(&mut body, guid, &mut self.remote_airborne_changes);
                            body.remote_velocity = Vector3::zero();
                            self.remote_stepped_poses.insert(guid, pose); // D4
                        }
                        // spawnz: a snap places it (see the hard set above).
                        body.remote_settle_pending = ctx.contact != Some(true);
                    } else {
                        // Near + contact: InterpolateTo with the NON-player
                        // blip radius (20/100, acclient.c:315872-315878),
                        // then ConstrainTo anchored on the object's OWN
                        // post-move position (acclient.c:145223-145227)
                        // with the shared start/max constants
                        // (acclient.c:315885-315929). `keep_heading` =
                        // `IsMovingTo()` (`MoveOrTeleport` :323492): the
                        // remote MoveTo pump (D5) sets
                        // `remote_moving_to` while a directive is active,
                        // so wire headings do not fight its steer.
                        // motion-remote-3: `GetAutonomyBlipDistance` reads
                        // the object's OWN cell (`InterpolateTo` :389053 →
                        // :315861-315880), not the target's — they differ
                        // only across a door threshold. `=off` keeps the
                        // target's.
                        let indoor = if leash {
                            body.pose.is_indoors()
                        } else {
                            pose.is_indoors()
                        };
                        let blip = if indoor {
                            REMOTE_BLIP_INDOOR_M
                        } else {
                            REMOTE_BLIP_OUTDOOR_M
                        };
                        let queued = body
                            .position_manager
                            .remote_interpolate_to(body.pose, pose, body.remote_moving_to, blip);
                        if !queued && !body.remote_moving_to && remote_rest_heading_enabled() {
                            // motion-remote-2 (2026-10-13, `?remoteRestHeading`):
                            // the ≤0.05 m arm takes the wire heading unless
                            // keep_heading — `set_heading(get_heading(p))`, then
                            // StopInterpolating (acclient.c:389129-389136). Yaw
                            // only; the position stays. Before, an at-rest body
                            // kept the heading its own turn integration left, and
                            // that stale heading seeded the next root-motion walk,
                            // MoveTo turn and heading-owned row (turn / arrival /
                            // D5 rows reach applyManagedPose on the DEFAULT path,
                            // so it was already drawn at the start of a turn).
                            body.pose.rotation = holtburger_common::Quaternion::from_heading(
                                pose.rotation.to_heading(),
                            );
                        }
                        if leash {
                            // motion-remote-3: queued or stopped, the arm
                            // returned 1 — re-arm on the body's own cell.
                            rearm_remote_leash(&mut body);
                        } else if queued {
                            let start = if indoor {
                                CONSTRAINT_LEASH_INDOOR_M
                            } else {
                                CONSTRAINT_LEASH_OUTDOOR_M
                            };
                            let max = if indoor {
                                CONSTRAINT_MAX_INDOOR_M
                            } else {
                                CONSTRAINT_MAX_OUTDOOR_M
                            };
                            // Anchored on the object's own pose: the
                            // running offset starts at zero (retail
                            // constrains to `object->m_position`).
                            body.position_manager.remote_constrain_to(0.0, start, max);
                        }
                        // spawnz: the server says it stands on something
                        // there (`IS_GROUNDED`, ACE PositionPack.cs:72 from
                        // its OnWalkable) — even a floor the scene lacks.
                        if ctx.contact == Some(true) {
                            body.remote_settle_pending = false;
                        }
                        body.sampling.mode = mode;
                    }
                }
            } else if body.position_manager.queue_active() {
                // Ctx-less reconcile (VectorUpdate / bookkeeping paths)
                // while the remote manager owns the working pose: update
                // everything EXCEPT `body.pose` — retail's
                // `DoVectorUpdate` sets velocity without relocating the
                // object (acclient.c:143459-143480), and the legacy
                // snap-to-`entity.position` here would stomp the eased
                // pose every vector frame. Documented S8 deviation;
                // unreachable with the flag off.
                body.sampling.mode = mode;
            } else if body_existed && prior_authoritative_pose == Some(pose) {
                // OpenAC comparison 2026-10-04 (remote motion D7): a
                // ctx-less reconcile carrying the wire pose this body
                // already absorbed is a velocity/bookkeeping update — the
                // VectorUpdate of a jump. Retail `DoVectorUpdate` only
                // `set_velocity`s (acclient.c:143459-143480); snapping to
                // the last wire pose here dragged a root-motion-advanced
                // runner back to where its last UpdatePosition put it, at
                // the very moment it jumped.
                body.sampling.mode = mode;
            } else {
                // A relocating ctx-less reconcile (re-create / bookkeeping
                // with a NEW pose) places the body: any arc or slide it was
                // flying is over (D7 wave 3, critic issue 5).
                if let SpatialBodyId::Entity(guid) = body_id {
                    end_remote_arc(&mut body, guid, &mut self.remote_airborne_changes);
                }
                body.remote_velocity = Vector3::zero();
                // spawnz: the CreateObject seed (a new body lands here) and a
                // re-create carry no contact bit — the object may float. A
                // rotation-only bookkeeping write (`set_entity_rotation`,
                // only off the spine) keeps the request as it was.
                let moved = prior_authoritative_pose.is_none_or(|prior| {
                    prior.landblock_id != pose.landblock_id || prior.coords != pose.coords
                });
                if moved || !body_existed {
                    body.remote_settle_pending = true;
                }
                body.pose = pose;
                body.sampling.mode = mode;
            }
        } else {
            let mut pose = pose;
            if self.local_retail_leash && matches!(body_id, SpatialBodyId::LocalPlayer(_)) {
                match sync {
                    AuthoritativeBodySync::Reset => {
                        // Physics-parity 2026-07-03 (dossier A F14d) — the
                        // retail TELEPORT arm (acclient.c:145196-145207):
                        // TeleportPlayer, `ConstrainTo` the arrival position
                        // (seed 0 — the pose adopts the arrival below),
                        // `set_velocity(0)`. `stop()` first: a teleport
                        // clears pending interpolation before the re-arm.
                        let indoor = pose.is_indoors();
                        let leash_start = if indoor {
                            CONSTRAINT_LEASH_INDOOR_M
                        } else {
                            CONSTRAINT_LEASH_OUTDOOR_M
                        };
                        let leash_max = if indoor {
                            CONSTRAINT_MAX_INDOOR_M
                        } else {
                            CONSTRAINT_MAX_OUTDOOR_M
                        };
                        body.position_manager.stop();
                        body.position_manager.set_retail_leash(true);
                        body.position_manager
                            .remote_constrain_to(0.0, leash_start, leash_max);
                        body.velocity = Vector3::zero();
                    }
                    AuthoritativeBodySync::ForceBlip => {
                        // FU4 — the retail FORCE arm
                        // (acclient.c:145236-145243): `set_heading(pos,
                        // get_heading(player))` BEFORE `BlipPlayer` — the
                        // hard snap KEEPS the player's own heading; NO
                        // `ConstrainTo`, NO velocity zeroing (the wire
                        // velocity assigned above stands). Pending interp
                        // still clears (a blip replaces the working pose).
                        body.position_manager.stop();
                        body.position_manager.set_retail_leash(true);
                        pose = WorldPosition {
                            rotation: body.pose.rotation,
                            ..pose
                        };
                    }
                    AuthoritativeBodySync::Snapshot => {}
                }
            }
            body.pose = pose;
            body.sampling.mode = mode;
        }

        self.body_store.register_body(body);
    }

    /// A2-P2 (2026-06-12, W3+ S8) — per-slice remote manager step: the
    /// retail `PositionManager::UseTime` + `adjust_offset` slot that
    /// `CPhysicsObj::update_object` runs after MovementManager/PartArray
    /// (acclient.c:322884-322886, 320029-320032), brought to every
    /// remote `Entity` body with an active node queue. `quantum` is one
    /// solver slice (≤ MAX_QUANTUM). `max_speed` is the retail
    /// `get_adjusted_max_speed() * 2` from the body's interpreted motion
    /// ([`SpatialBody::adjusted_max_speed`]; S8 OPEN Q5 closed 2026-10-04). Contact gates per the body's last wire flag
    /// (`None` → contact, S8 OPEN Q6). Stepped poses land in the
    /// [`Self::take_remote_stepped_poses`] ledger for the JS export.
    /// Flag off (default) = zero work, byte-identical.
    pub fn step_remote_position_managers(&mut self, quantum: f32) {
        self.step_remote_inner(quantum, None);
    }

    /// MoveTo refactor phase B (2026-10-10) — the per-slice remote step
    /// with the per-object movement spine. `kinematics` is the MOTK asset
    /// the movers' root motion reads ([`root_motion`]); `now` is the MoveTo
    /// progress clock. With the spine inactive (`?remoteSpine=off`) this is
    /// exactly [`Self::step_remote_position_managers`].
    ///
    /// Spine order, per retail `UpdateObjectInternal`
    /// (acclient.c:322719-322891): every body moves by its object's own
    /// motion (root motion → PositionManager → the floor), THEN
    /// `MovementManager::UseTime` runs ([`Self::step_remote_movers`]) — the
    /// MoveTo `_DoMotion`s it issues are next slice's motion.
    pub fn step_remote_objects(
        &mut self,
        quantum: f32,
        kinematics: Option<&MotionKinematics>,
        now: Instant,
    ) {
        if !self.remote_spine_active() {
            self.step_remote_inner(quantum, None);
            return;
        }
        let roots = self.remote_root_motions(kinematics);
        self.step_remote_spine(quantum, &roots, &HashMap::new(), now);
    }

    /// MoveTo refactor phase C — the spine step with this slice's
    /// transition-resolved moves (`WorldState::step_remote_objects`): a
    /// resolved body takes the swept pose instead of the floor sample.
    pub(crate) fn step_remote_spine(
        &mut self,
        quantum: f32,
        roots: &HashMap<Guid, RootMotion>,
        resolved: &HashMap<Guid, ResolvedRemoteMove>,
        now: Instant,
    ) {
        let before: HashMap<Guid, Vector3> = self
            .body_store
            .bodies
            .values()
            .filter_map(|body| match body.id {
                SpatialBodyId::Entity(guid) => Some((guid, body.pose.global_coords())),
                _ => None,
            })
            .collect();
        self.step_remote_inner(quantum, Some(SpineStep { roots, resolved }));
        // Phase G: `cached_velocity` = the realized offset ÷ quantum
        // (`UpdateObjectInternal`, acclient.c:322815).
        if quantum > 0.0 {
            for body in self.body_store.bodies.values_mut() {
                if let SpatialBodyId::Entity(guid) = body.id
                    && let Some(&from) = before.get(&guid)
                {
                    let delta = body.pose.global_coords() - from;
                    body.cached_velocity = delta * (1.0 / quantum);
                }
            }
        }
        self.step_remote_movers(now);
    }

    /// The remote walk gate shared by the floor-sampled move and the
    /// transition planner: the body's own motion moves it unless an
    /// interpolation node owns this slice (`adjust_offset` replaces the
    /// offset on contact, acclient.c:389178), it is out of contact, or the
    /// sticky lane holds it.
    fn remote_walk_gate(&self, body: &SpatialBody, guid: Guid) -> bool {
        self.remote_root_motion_enabled
            && !body.position_manager.queue_active()
            && body.last_wire_contact.unwrap_or(true)
            && !self.remote_sticky_targets.contains_key(&guid)
    }

    /// MoveTo refactor phase C — plan this slice's remote moves for the
    /// transition (`spatial::remote_transition`): every remote within
    /// `radius` of the local player that its OWN motion (`roots`) or a
    /// landing slide moves, indoors included. Same walk gate and slide as the
    /// floor-sampled move, so the two never disagree on who moves.
    pub(crate) fn plan_remote_moves(
        &self,
        quantum: f32,
        roots: &HashMap<Guid, RootMotion>,
        radius: f32,
    ) -> Vec<RemoteMovePlan> {
        let Some(player) = self
            .body_store
            .bodies
            .values()
            .find(|body| matches!(body.id, SpatialBodyId::LocalPlayer(_)))
            .map(|body| body.pose.global_coords())
        else {
            return Vec::new();
        };
        let up = Vector3::new(0.0, 0.0, 1.0);
        let leash_on = remote_leash_enabled();
        self.body_store
            .bodies
            .values()
            .filter_map(|body| {
                let SpatialBodyId::Entity(guid) = body.id else {
                    return None;
                };
                if body.remote_arc.is_some() {
                    return None;
                }
                let here = body.pose.global_coords();
                let (dx, dy) = (here.x - player.x, here.y - player.y);
                if dx * dx + dy * dy > radius * radius {
                    return None;
                }
                let to_world = |v: Vector3| {
                    if v.x != 0.0 || v.y != 0.0 {
                        body.pose.rotation.rotate_vector(v)
                    } else {
                        Vector3::zero()
                    }
                };
                // motion-remote-1: the walk travels at the object's scale;
                // walking off a ledge leaves at the unscaled speed
                // (`get_leave_ground_velocity`, acclient.c:343806).
                let (walk_v, leave_walk_v) = if self.remote_walk_gate(body, guid) {
                    roots.get(&guid).map_or_else(
                        || (Vector3::zero(), Vector3::zero()),
                        |m| (to_world(m.velocity), to_world(m.unscaled_velocity)),
                    )
                } else {
                    (Vector3::zero(), Vector3::zero())
                };
                let sliding = self.remote_jump_arc_enabled && body.remote_velocity != Vector3::zero();
                // motion-remote-3 (`?remoteLeash`): the leash scales the
                // walk only (`remote_leash_scale`); a halted walker with no
                // slide plans nothing.
                let leash = if leash_on { remote_leash_scale(body) } else { 1.0 };
                if (walk_v == Vector3::zero() || leash == 0.0) && !sliding {
                    return None;
                }
                let (slide_offset, slide_v) = if sliding {
                    let n = body
                        .remote_contact_plane
                        .map(|(plane, _)| plane.normal)
                        .filter(|n| n.z > 0.0)
                        .unwrap_or(up);
                    retail_physics_slice(body.remote_velocity, Some(n), quantum)
                } else {
                    (Vector3::zero(), Vector3::zero())
                };
                let walk_offset =
                    Vector3::new(walk_v.x * quantum * leash, walk_v.y * quantum * leash, 0.0);
                let mut end = body.pose;
                end.coords = end.coords
                    + Vector3::new(
                        walk_offset.x + slide_offset.x,
                        walk_offset.y + slide_offset.y,
                        0.0,
                    );
                Some(RemoteMovePlan {
                    guid,
                    begin: body.pose,
                    end,
                    walk_v,
                    walk_offset,
                    leave_walk_v,
                    slide_v: Vector3::new(slide_v.x, slide_v.y, 0.0),
                    contact_plane: body.remote_contact_plane,
                    wall_normal: body.remote_wall_normal,
                })
            })
            .collect()
    }

    /// MoveTo refactor phase B — each remote mover's body motion this
    /// instant: its interpreted state through its motion table
    /// ([`root_motion`]). Movers at rest are left out. Every object at scale
    /// 1.0 (see [`Self::remote_root_motions_scaled`]).
    pub(crate) fn remote_root_motions(
        &self,
        kinematics: Option<&MotionKinematics>,
    ) -> HashMap<Guid, RootMotion> {
        self.remote_root_motions_scaled(kinematics, |_| 1.0)
    }

    /// [`Self::remote_root_motions`] with each object's travel at
    /// `scale_of(guid)` × its motion's speed (motion-remote-1:
    /// `UpdatePositionInternal` scales the offset origin by `m_scale`,
    /// acclient.c:320014-320020; [`RootMotion::scaled`]). The scale is read
    /// every slice, so a runtime ObjScale change applies at once.
    /// `?remoteRootScale=off` ignores it.
    pub(crate) fn remote_root_motions_scaled(
        &self,
        kinematics: Option<&MotionKinematics>,
        scale_of: impl Fn(Guid) -> f32,
    ) -> HashMap<Guid, RootMotion> {
        self.remote_movers
            .iter()
            .filter_map(|(guid, mover)| {
                let interp = mover.movement.motion_interp_ref()?;
                let table = match (kinematics, mover.motion_table_id) {
                    (Some(kinematics), Some(motion_table_id)) => Some(MotionTableRef {
                        kinematics,
                        motion_table_id,
                    }),
                    _ => None,
                };
                let mut motion = root_motion(&interp.interpreted_state, table);
                if self.remote_root_scale_enabled {
                    motion = motion.scaled(scale_of(*guid));
                }
                (!motion.is_still()).then_some((*guid, motion))
            })
            .collect()
    }

    /// MoveTo refactor phase B — `MovementManager::UseTime` for every
    /// remote object after its body moved this slice (retail runs it after
    /// the transition, acclient.c:322879): the per-object completion pump
    /// (`CPartArray::HandleMovement` → `MotionTableManager::UseTime`,
    /// :325106-325112) and the MoveToManager step (:346018). The
    /// `_DoMotion`s the step issues land on the same interp the next
    /// slice's root motion reads, so a MoveTo moves the body exactly the way
    /// any other motion does: a TurnRight node turns it at its table's turn
    /// rate until `HandleTurnToHeading` sees the overshoot (:345712), a
    /// RunForward node runs it along its facing, the 20° aux turns steer it
    /// (:345577-345651). The heading snap and the sticky-bit arrival stick
    /// are applied here; a target that left the world cancels 0x37
    /// (:346086).
    fn step_remote_movers(&mut self, now: Instant) {
        let guids: Vec<Guid> = self.remote_movers.keys().copied().collect();
        for guid in guids {
            let Some((pose, on_contact, interpolating)) = self.remote_moveto_view(guid) else {
                continue;
            };
            let target = self
                .remote_movers
                .get(&guid)
                .and_then(|mover| mover.movement.moveto_directive_target());
            let live_target_pose = target.and_then(|t| self.resolve_remote_sticky_target_pose(t));
            let target_velocity = target.map_or_else(Vector3::zero, |t| self.realized_velocity(t));
            let own_speed = self
                .body_store
                .body(SpatialBodyId::Entity(guid))
                .map_or(0.0, |body| body.cached_velocity.length());
            let voyeur_enabled = self.target_voyeur_enabled;
            let Some(mover) = self.remote_movers.get_mut(&guid) else {
                continue;
            };
            // Phase G: the MoveTo steers at what the target REPORTS
            // (`motion::target_voyeur`), not its live pose.
            let target_pose = match (voyeur_enabled, target, live_target_pose) {
                (true, Some(target), Some(live)) => {
                    let voyeur = mover
                        .voyeur
                        .get_or_insert_with(|| TargetVoyeur::new(target));
                    if voyeur.target() != target {
                        *voyeur = TargetVoyeur::new(target);
                    }
                    let _ = voyeur.poll(now, live, target_velocity);
                    voyeur.reported()
                }
                _ => {
                    mover.voyeur = None;
                    live_target_pose
                }
            };
            // Remote unstick requests stay dropped (spec §7 OQ-3, as the
            // registry pump did).
            let _ = mover.movement.pump_completions(now);
            let mut effects = MotionSideEffects::default();
            let out = if !mover.movement.is_moveto_active() {
                None
            } else if target.is_some() && live_target_pose.is_none() {
                let _ = mover
                    .movement
                    .cancel_moveto_with_effects(0x37, on_contact, &mut effects);
                None
            } else {
                let view = MoveToView {
                    on_walkable_contact: on_contact,
                    self_pos: pose,
                    self_radius: mover.radius,
                    self_height: mover.height,
                    target_pos: target_pose,
                    motions_pending: mover.movement.moveto_motions_pending(),
                    is_interpolating: interpolating,
                    now,
                };
                Some(mover.movement.use_time_moveto(&view, &mut effects))
            };
            let moving_to = mover.movement.is_moveto_active();
            // Phase G: `HandleMoveToPosition`'s tail — lead the target by
            // this mover's time to get there (acclient.c:345695-345707).
            match (&mut mover.voyeur, live_target_pose) {
                (Some(voyeur), Some(live)) if moving_to => {
                    voyeur.tune_quantum(pose.distance_to(&live), own_speed);
                }
                _ => {}
            }
            if !moving_to {
                mover.voyeur = None;
            }
            self.apply_remote_moveto_step(guid, out);
        }
    }

    /// The world-facing tail of one remote MoveToManager step — the slice's
    /// ([`Self::step_remote_movers`]) and the unpack's
    /// ([`Self::begin_remote_moveto`]): the body's `IsMovingTo()` latch, the
    /// `HandleTurnToHeading` arrival snap (`set_heading`, acclient.c:345744),
    /// the sticky-bit arrival stick (:345553-345566) and the node motion's
    /// phase edge.
    fn apply_remote_moveto_step(
        &mut self,
        guid: Guid,
        out: Option<crate::motion::move_to::MoveToDriveOutput>,
    ) {
        let Some(mover) = self.remote_movers.get(&guid) else {
            return;
        };
        let moving_to = mover.movement.is_moveto_active();
        let node_motion = mover.movement.moveto_node_motion();
        let node_speed = mover
            .movement
            .motion_interp_ref()
            .map_or(1.0, |interp| node_phase_speed(&interp.interpreted_state, node_motion));
        let holder_radius = mover.radius;
        if let Some(body) = self.body_store.body_mut(SpatialBodyId::Entity(guid)) {
            body.remote_moving_to = moving_to;
            if let Some(heading) = out.as_ref().and_then(|out| out.set_heading) {
                body.pose.rotation = holtburger_common::Quaternion::from_heading(heading);
                let pose = body.pose;
                self.remote_sticky_stepped.insert(guid);
                self.remote_stepped_poses.insert(guid, pose);
            }
        }
        if let Some((target, target_radius, _height)) = out.and_then(|out| out.stick_to) {
            self.stick_remote_entity_to(guid, target, holder_radius, target_radius);
        }
        self.note_remote_moveto_motion_speed(guid, node_motion, node_speed);
    }

    /// The remote step body: legacy lanes when `spine` is `None`; with the
    /// spine, the movers' root motion replaces the D1 walk, the NETSYNC-3
    /// turn and the D5 steer (see [`Self::step_remote_objects`]).
    fn step_remote_inner(&mut self, quantum: f32, spine: Option<SpineStep<'_>>) {
        if !self.remote_interp_enabled {
            return;
        }
        // A2-P3 R2: resolve every sticky target's live pose BEFORE the
        // mutable body walk (the per-slice refresh that replaces
        // retail's TargetManager update stream for remotes — same
        // explicit-feed deviation the local lane documents on
        // `stick_local_player_to`, taken one step further: re-resolved
        // every slice so a moving target — usually the LOCAL player,
        // the F3-4 kiting case — is tracked at full rate). Empty (zero
        // work) unless `?stickyRetail=on` armed the switch AND a sticky
        // install landed.
        let sticky_feeds: HashMap<Guid, (Guid, f32, f32, Option<WorldPosition>)> =
            if self.remote_sticky_enabled && !self.remote_sticky_targets.is_empty() {
                self.remote_sticky_targets
                    .iter()
                    .map(|(&holder, &(target, my_radius, target_radius))| {
                        (
                            holder,
                            (
                                target,
                                my_radius,
                                target_radius,
                                self.resolve_remote_sticky_target_pose(target),
                            ),
                        )
                    })
                    .collect()
            } else {
                HashMap::new()
            };
        // OpenAC comparison 2026-10-04 (remote motion D1). Retail moves every
        // remote object EVERY frame by its motion (`UpdatePositionInternal`:
        // the part array's root motion, then `PositionManager::adjust_offset`
        // REPLACES it only while an interpolation node is active); the
        // interp queue is a correction, not the locomotion. We only stepped
        // bodies with an active queue, so between UpdatePositions a running
        // mob stopped dead while its run cycle kept playing — stop-go
        // sliding, worst for other players (~1 position/s). Idle OUTDOOR
        // bodies on contact now advance by the retail state velocity
        // (`get_state_velocity`) with Z on the terrain collision surface.
        // Indoor bodies stay queue-only: remotes run no wall collision here,
        // and a 0.2–1 s dead-reckon could cut through a wall. A body over
        // non-resident terrain does not move.
        // D7 wave 3: the same walk carries any sliding physics velocity (a
        // landing's tangential velocity decaying under friction,
        // `calc_friction` :316091), stands on the highest floor the scene
        // holds (terrain, building floors — `remote_ground_at`), and LEAVES
        // the ground when the floor ahead drops more than the step-down
        // height (walked off a ledge: retail `LeaveGround` :344457 takes the
        // state velocity, `get_leave_ground_velocity` :343806, and gravity
        // takes over).
        let up = Vector3::new(0.0, 0.0, 1.0);
        let step_up = super::physics::PLAYER_STEP_UP_HEIGHT;
        let step_down = super::physics::PLAYER_STEP_DOWN_HEIGHT;
        // motion-remote-3 (`?remoteLeash`): the leash scales each move's
        // walk (`remote_leash_scale`); the 4th field is the walk offset the
        // move applied, accumulated into the leash below.
        let leash_on = remote_leash_enabled();
        let ground_moves: HashMap<Guid, (WorldPosition, Vector3, bool, Vector3)> = self
            .body_store
            .bodies
            .values()
            .filter_map(|body| {
                let SpatialBodyId::Entity(guid) = body.id else {
                    return None;
                };
                // MoveTo refactor phase C: a move the transition resolved
                // (`WorldState::step_remote_objects`) — walls, objects,
                // step-up/down, indoors — replaces the floor sample.
                if let Some(r) = spine.and_then(|s| s.resolved.get(&guid)) {
                    return Some((guid, (r.pose, r.velocity, r.leave_ground, r.walk_offset)));
                }
                // D7: retail zeroes root motion off walkable ground
                // (UpdatePositionInternal acclient.c:320014-320025); the arc
                // below moves an airborne body.
                if body.remote_arc.is_some() || body.pose.is_indoors() {
                    return None;
                }
                let walk = self.remote_walk_gate(body, guid);
                // D5: an active remote MoveTo steer supplies the motion the
                // retail MoveToManager `_DoMotion`s (RunForward / WalkForward
                // × movement_params.speed — `remote_moveto_forward_speed`; a
                // turn node moves nothing forward). R3 moveto-3: along the
                // body's OWN facing, as the motion moves it (the legacy
                // bearing steer walked the direct bearing and slid sideways).
                let drive = if self.remote_moveto_enabled { body.remote_moveto } else { None };
                // MoveTo refactor phase B: under the spine the walk is the
                // object's OWN motion — its interpreted state through its
                // motion table (a MoveTo's RunForward included), along its
                // facing, as `CSequence::apply_physics` moves it
                // (acclient.c:339860).
                // motion-remote-1: `velocity` travels at the object's scale,
                // `unscaled_velocity` is the leave-ground velocity below.
                let spine_v = spine.map(|spine| {
                    let (v_local, unscaled_local) = if walk {
                        spine.roots.get(&guid).map_or_else(
                            || (Vector3::zero(), Vector3::zero()),
                            |motion| (motion.velocity, motion.unscaled_velocity),
                        )
                    } else {
                        (Vector3::zero(), Vector3::zero())
                    };
                    let to_world = |v: Vector3| {
                        if v.x != 0.0 || v.y != 0.0 {
                            body.pose.rotation.rotate_vector(v)
                        } else {
                            Vector3::zero()
                        }
                    };
                    (to_world(v_local), to_world(unscaled_local))
                });
                let walk_v = if let Some((v, _)) = spine_v { v } else { match drive {
                    Some(d) if walk && d.forward.is_some() => {
                        let y = remote_moveto_forward_speed(&d, d.forward == Some(true), body.my_run_rate);
                        if self.remote_moveto_facing_enabled {
                            body.pose.rotation.rotate_vector(Vector3::new(0.0, y, 0.0))
                        } else {
                            holtburger_common::Quaternion::from_heading(d.heading_rad)
                                .rotate_vector(Vector3::new(0.0, y.abs(), 0.0))
                        }
                    }
                    Some(_) => Vector3::zero(),
                    None => {
                        let v_local = if walk { body.state_velocity_local() } else { Vector3::zero() };
                        if v_local.x != 0.0 || v_local.y != 0.0 {
                            body.pose.rotation.rotate_vector(v_local)
                        } else {
                            Vector3::zero()
                        }
                    }
                } };
                let sliding = self.remote_jump_arc_enabled && body.remote_velocity != Vector3::zero();
                let leash = if leash_on { remote_leash_scale(body) } else { 1.0 };
                if (walk_v == Vector3::zero() || leash == 0.0) && !sliding {
                    return None;
                }
                let here = remote_ground_at(self, &body.pose, body.pose.coords.z + step_up);
                let (slide_offset, slide_v) = if sliding {
                    let n = here.map(|(_, n)| n).unwrap_or(up);
                    retail_physics_slice(body.remote_velocity, Some(n), quantum)
                } else {
                    (Vector3::zero(), Vector3::zero())
                };
                // Grounded: only the planar part moves the body (the
                // floor sets Z) — a normal component calc_friction left
                // (|v·n| >= 0.25) would lift it in retail's sweep; we have
                // none, so it is dropped (documented deviation).
                let slide_v = Vector3::new(slide_v.x, slide_v.y, 0.0);
                let walk_offset =
                    Vector3::new(walk_v.x * quantum * leash, walk_v.y * quantum * leash, 0.0);
                let mut next = body.pose;
                next.coords = next.coords
                    + Vector3::new(
                        walk_offset.x + slide_offset.x,
                        walk_offset.y + slide_offset.y,
                        0.0,
                    );
                let mut next = next.rebucket_outdoor_landblock().normalize_outdoor_cell();
                // Stopgap: standing well above every floor we can sample
                // means standing on one we cannot (a static's BSP, e.g. a
                // dock) — keep the height rather than drop through it.
                if here.is_some_and(|(z, _)| body.pose.coords.z - z > REMOTE_UNKNOWN_FLOOR_M) {
                    next.coords.z = body.pose.coords.z;
                    return Some((guid, (next, slide_v, false, walk_offset)));
                }
                let (z, _) = remote_ground_at(self, &next, body.pose.coords.z + step_up)?;
                if self.remote_jump_arc_enabled && body.pose.coords.z - z > step_down {
                    next.coords.z = body.pose.coords.z;
                    // `get_leave_ground_velocity` (acclient.c:343806-343833)
                    // REPLACES the velocity with the walk (state) velocity;
                    // only a zero walk velocity keeps the physics velocity.
                    // The state velocity has no object scale
                    // (motion-remote-1): the spine leaves at the unscaled walk.
                    let leave_walk_v = spine_v.map_or(walk_v, |(_, unscaled)| unscaled);
                    let leave_v = if walk_v != Vector3::zero() {
                        Vector3::new(leave_walk_v.x, leave_walk_v.y, 0.0)
                    } else {
                        slide_v
                    };
                    return Some((guid, (next, leave_v, true, walk_offset)));
                }
                next.coords.z = z;
                Some((guid, (next, slide_v, false, walk_offset)))
            })
            .collect();
        // OpenAC comparison 2026-10-04 (remote motion D7). Retail simulates
        // every remote: `CPhysics::UseTime` → `update_object`
        // (acclient.c:311375 → :323081) → `UpdatePhysicsInternal` (:317701):
        // |v| clamped to 50 (:317740-317747), offset += v·q + ½·a·q²
        // (:317756-317769), v += a·q (:317771-317776), a = gravity off the
        // ground (`calc_acceleration` :317787, -9.8 :45824). A body that left
        // the ground flies that arc HERE, in the one body the renderer draws —
        // so the managed row IS the arc and there is nothing to snap back to
        // on landing. It lands on whatever floor `remote_ground_at` finds.
        let arcs: HashMap<Guid, (WorldPosition, Vector3, f32, Option<Vector3>)> =
            if self.remote_jump_arc_enabled {
                self.body_store
                    .bodies
                    .values()
                    .filter_map(|body| {
                        let SpatialBodyId::Entity(guid) = body.id else {
                            return None;
                        };
                        let arc = body.remote_arc?;
                        let (mut next, v, mut landed) =
                            step_remote_arc(self, &arc, body.pose, body.remote_velocity, quantum);
                        let elapsed = arc.elapsed + quantum;
                        if landed.is_none() && elapsed >= arc.max_s {
                            let (z, n) = remote_ground_at(self, &next, next.coords.z + 0.05)
                                .unwrap_or((arc.takeoff_z, up));
                            next.coords.z = z;
                            landed = Some(n);
                        }
                        Some((guid, (next, v, elapsed, landed)))
                    })
                    .collect()
            } else {
                HashMap::new()
            };
        for body in self.body_store.bodies.values_mut() {
            let SpatialBodyId::Entity(guid) = body.id else {
                continue;
            };
            let mut stepped = false;
            if let Some(&(next, v, leave_ground, walk_offset)) = ground_moves.get(&guid) {
                // motion-remote-3: the leash accumulates the walk the move
                // applied — pre-sweep, as `ConstraintManager::adjust_offset`
                // runs before the transition (acclient.c:389506-389510).
                if leash_on {
                    body.position_manager.constraint.accumulate(walk_offset);
                }
                body.pose = next;
                body.remote_velocity = v;
                // Phase C: the transition's contact plane / wall normal carry
                // to the mover's next transition (retail `contact_plane`).
                if let Some(r) = spine.and_then(|s| s.resolved.get(&guid)) {
                    body.remote_contact_plane = r.contact_plane;
                    body.remote_wall_normal = r.wall_normal;
                }
                if leave_ground {
                    body.remote_contact_plane = None;
                    body.remote_arc = Some(super::RemoteArc {
                        takeoff_z: next.coords.z,
                        unsampled_floor: None,
                        elapsed: 0.0,
                        max_s: REMOTE_ARC_MAX_S,
                    });
                    self.remote_airborne_changes.push((guid, true));
                }
                stepped = true;
            }
            if let Some(&(next, v, elapsed, landed)) = arcs.get(&guid) {
                body.pose = next;
                match landed {
                    Some(normal) => {
                        end_remote_arc(body, guid, &mut self.remote_airborne_changes);
                        // Landing bounce (handle_all_collisions
                        // :321865-321886) — the tangential velocity then
                        // slides out under friction in the ground move.
                        // Indoors there is no wall sweep for a slide.
                        body.remote_velocity = if next.is_indoors() {
                            Vector3::zero()
                        } else {
                            remote_landing_bounce(v, normal)
                        };
                        // HitGround: the body's OWN contact is back (retail
                        // transient CONTACT, which gates interp at :389208
                        // and root motion at :320014). A stale mid-air wire
                        // bit must not keep a landed runner frozen until
                        // the next grounded UpdatePosition.
                        body.last_wire_contact = Some(true);
                    }
                    None => {
                        body.remote_velocity = v;
                        if let Some(arc) = body.remote_arc.as_mut() {
                            arc.elapsed = elapsed;
                        }
                    }
                }
                stepped = true;
            }
            // NETSYNC-3 (2026-10-07, `?remoteTurn`): the interpreted TURN
            // axis rotates the body every slice, as retail moves each object
            // by its sequence: `CSequence::apply_physics` rotates the offset
            // frame by omega × quantum (acclient.c:339860; omega = speed ×
            // MotionData.omega, :337431/:337477) and `UpdatePositionInternal`
            // composes it onto the object (:319989). Pre-fix a remote running
            // in an arc dead-reckoned in a straight line from the last wire
            // heading (Coldeve capture: median 27° heading error at the next
            // correction, 30-80° for turning bots). Same ownership as the
            // walk: an active interpolation node REPLACES the offset frame,
            // rotation included, while the body has contact (adjust_offset
            // :389178-389268); a MoveTo steer (D5, below) or the sticky lane
            // owns the heading itself. Airborne bodies still turn (retail
            // zeroes only the origin off the ground, :320014-320025). AFTER
            // the ground move / arc: they write `body.pose` wholesale. The
            // row exports heading-owned (the sticky-row channel) so JS
            // applies the turned quaternion instead of easing to the stale
            // wire heading.
            if (spine.is_some() || self.remote_turn_enabled)
                && body.remote_moveto.is_none()
                && !self.remote_sticky_targets.contains_key(&guid)
            {
                let interp_owns = body.position_manager.queue_active()
                    && body.remote_arc.is_none()
                    && body.last_wire_contact.unwrap_or(true);
                // MoveTo refactor phase B: under the spine the turn rate is
                // the object's own motion — its table's TurnRight omega ×
                // the interp's turn speed, a MoveTo turn node or aux turn
                // included (it turns PAST a node like retail's motion, so
                // `HandleTurnToHeading`'s strict overshoot test completes it).
                let omega_z = match spine {
                    Some(spine) => spine.roots.get(&guid).map_or(0.0, |motion| motion.omega_z),
                    None => body.state_omega_z(),
                };
                if !interp_owns && omega_z.is_finite() && omega_z != 0.0 {
                    let half = 0.5 * omega_z * quantum;
                    let spin = holtburger_common::Quaternion {
                        w: half.cos(),
                        x: 0.0,
                        y: 0.0,
                        z: half.sin(),
                    };
                    body.pose.rotation = body.pose.rotation.multiply(spin).normalize();
                    self.remote_sticky_stepped.insert(guid);
                    stepped = true;
                }
            }
            // D5: turn toward the MoveTo heading at the retail turn rate.
            // AFTER the ground move / arc above: those write `body.pose`
            // wholesale from a pose computed before this slice's turn, so a
            // turn applied first was overwritten (the rotation never moved).
            // (the TurnRight cycle's π/2 rad/s — motion-table data,
            // unverified — × the run turn factor 1.5 of
            // `apply_run_to_command`, acclient.c:343469). The heading rides
            // the export as a heading-owned row (the sticky-row channel: JS
            // applies its quaternion).
            // R3 (2026-10-08): the turn is the MOTION the MoveToManager
            // holds (`remote_moveto_turn_delta`): a turn node turns past the
            // node and holds (moveto-2), a walk turns only by its aux turn
            // (moveto-3). Gates: the pump's own contact view
            // (`remote_moveto_view`: `last_wire_contact != Some(false)`) — a
            // body the pump does not step must not turn, it would never see
            // the overshoot — and, under the facing steer, an active
            // interpolation node on contact, which REPLACES the offset frame
            // rotation included (`adjust_offset` keep_heading,
            // acclient.c:389178; the NETSYNC-3 `interp_owns` predicate).
            if self.remote_moveto_enabled
                && body.remote_arc.is_none()
                && body.last_wire_contact != Some(false)
                && let Some(drive) = body.remote_moveto
                && !(self.remote_moveto_facing_enabled && body.position_manager.queue_active())
            {
                // NETSYNC-3: the body's own motion-table TurnRight rate
                // (|MotionData.omega.z|; player tables 1.5 rad/s, DAT-pinned —
                // the π/2 here was the "unverified" guess), else the player
                // value; `?remoteTurn=off` keeps the old π/2.
                let base = if self.remote_turn_enabled {
                    body.remote_turn_omega_z
                        .map(f32::abs)
                        .filter(|w| w.is_finite() && *w > 0.0)
                        .unwrap_or(-super::RETAIL_HUMAN_TURN_RIGHT_OMEGA_Z)
                } else {
                    std::f32::consts::FRAC_PI_2
                };
                // R3 moveto-5: × movement_params.speed (adjust_motion scales
                // the turn's omega). × 1.5 only under a Run walk (the aux
                // turn's hold key, apply_run_to_command TurnRight
                // :343469); whether a turn NODE's Invalid hold key resolves
                // to Run (raw_state.current_holdkey) is untraced — it keeps
                // the walk rate.
                let run_factor = if drive.forward == Some(true) { 1.5 } else { 1.0 };
                let rate = base * remote_moveto_speed(&drive) * run_factor;
                let current = body.pose.rotation.to_heading();
                let turn = remote_moveto_turn_delta(
                    &drive,
                    current,
                    rate * quantum,
                    self.remote_moveto_facing_enabled,
                );
                if turn.abs() > 1e-5 {
                    body.pose.rotation = holtburger_common::Quaternion::from_heading(current + turn);
                    self.remote_sticky_stepped.insert(guid);
                    stepped = true;
                }
            }
            if body.position_manager.queue_active() {
                // Interp idles while the object is out of contact
                // (acclient.c:389208) — its own arc, or the wire's bit.
                let on_contact =
                    body.remote_arc.is_none() && body.last_wire_contact.unwrap_or(true);
                // Retail `adjust_offset` (acclient.c:389228-389240):
                // `my_max_speed = get_adjusted_max_speed() * 2.0`, the
                // 7.5 m/s MAX_INTERPOLATED_VELOCITY floor only when that is
                // ~0. Was a hard 0.0 here, so every remote caught up at
                // 7.5 m/s — below even a run-rate-1.0 runner's 8 m/s — and
                // fast mobs fell further behind each update (OpenAC
                // comparison 2026-10-04, remote motion D2).
                let max_speed = body.adjusted_max_speed() * 2.0;
                let (outcome, commands) =
                    body.position_manager
                        .step_remote(body.pose, quantum, max_speed, on_contact);
                // Apply the drain's physics side effects (retail UseTime
                // calls SetPositionSimple/set_velocity directly,
                // acclient.c:389320-389368).
                for command in commands {
                    match command {
                        InterpolationCommand::SetPosition(pos) => body.pose = pos,
                        InterpolationCommand::SetVelocity(v) => body.velocity = v,
                    }
                }
                match outcome {
                    InterpStep::Progressed { pose } | InterpStep::Completed { pose } => {
                        body.pose = pose;
                    }
                    // Failed leaves the working pose; the queue recovers via
                    // the next drain's blipto. Idle: nothing stepped.
                    InterpStep::Failed { .. } | InterpStep::Idle => {}
                }
                stepped = true;
            }
            // A2-P3 R2 — the REMOTE sticky slice, AFTER the interp/
            // constraint drain on the same working pose (chain shape
            // matches the landed LOCAL lane: sticky applied to the
            // already-interp-stepped pose; retail orders interp →
            // sticky → constraint, acclient.c:388287-388304 — the
            // constraint-after-sticky half is the same documented
            // deviation as Stage L3). No contact gate — retail sticky
            // has none (acclient.c:388519-388601).
            if let Some(&(target, my_radius, target_radius, feed)) = sticky_feeds.get(&guid) {
                // Lazy install: the wire install may have arrived
                // before this body existed (KIND_MOTION before the
                // first routed UpdatePosition) — arm the manager the
                // first slice the body is steppable.
                if body.position_manager.sticky_object_id() != Some(target) {
                    body.position_manager.stick_to(target, target_radius);
                }
                if let Some(pose) = feed {
                    body.position_manager.sticky_handle_update_target(target, pose);
                }
                if body.position_manager.sticky_use_time(quantum) {
                    // Retail 1.0 s timeout (acclient.c:388605-388620) —
                    // THE F3-4 "glued mob never times out" closer. The
                    // manager already cleared itself; drop the index
                    // entry so no re-install fires.
                    self.remote_sticky_targets.remove(&guid);
                } else if let Some(pose) = body.position_manager.step_sticky_pose(
                    body.pose, my_radius,
                    // R3 moveto-6: retail `get_max_speed()` for a remote —
                    // `my_run_rate × 4` (acclient.c:343486; its weenie has
                    // no InqRunRate) — pulled at ×5 (:388519). The 15 m/s
                    // floor stays inside for a degenerate 0.
                    body.my_run_rate.max(0.0) * 4.0,
                    quantum,
                ) {
                    body.pose = pose;
                    self.remote_sticky_stepped.insert(guid);
                    stepped = true;
                }
            }
            // R3 moveto-3: a MoveTo drive owns the body's heading
            // (`IsMovingTo()` → keep_heading) whether or not it turned this
            // slice — the facing walk runs straight inside the 20° deadband
            // and the turn idles under an interp node — so its grounded
            // stepped rows stay heading-owned (JS applies the body's
            // quaternion, not its wire-heading ease). The old continuous
            // turn flagged them as a side effect.
            if stepped
                && body.remote_arc.is_none()
                && ((self.remote_moveto_enabled && body.remote_moveto.is_some())
                    || (spine.is_some() && body.remote_moving_to))
            {
                self.remote_sticky_stepped.insert(guid);
            }
            if stepped {
                self.remote_stepped_poses.insert(guid, body.pose);
            }
        }
    }

    /// A2-P3 R2 — best-known live pose for a REMOTE sticky target:
    /// the target's own managed body (`Entity` — the freshest, the
    /// interp/sticky-stepped working pose), the LOCAL player's body
    /// (mob-glued-to-player is THE F3-4 case), then the wire-fed
    /// `entity_poses` stash. `None` ⇒ the holder's sticky no-ops this
    /// slice (retail `Initialized == false` semantics,
    /// acclient.c:388691-388720).
    fn resolve_remote_sticky_target_pose(&self, target: Guid) -> Option<WorldPosition> {
        if let Some(body) = self.body_store.body(SpatialBodyId::Entity(target)) {
            return Some(body.pose);
        }
        if let Some(body) = self.body_store.body(SpatialBodyId::LocalPlayer(target)) {
            return Some(body.pose);
        }
        self.entity_poses.get(&target).copied()
    }

    /// A2-P3 R2 — `CPhysicsObj::stick_to_object` for a REMOTE entity
    /// (`?stickyRetail=on`; retail sticks WHATEVER object the movement
    /// message addresses, acclient.c:339546-339560). Re-stick re-arms
    /// the 1.0 s timeout (retail `StickTo` replaces the prior target,
    /// acclient.c:388665-388690 — ACE re-sends the sticky bit on every
    /// chase MoveTo + melee swing, so a live chase keeps re-arming).
    /// Radius `0.0` fallback per spec S9 OPEN Q3 (standoff degrades to
    /// the −0.3-clamped cylinder distance; no Rust-side per-entity
    /// physics radius yet). Inert unless the runtime switch is armed.
    pub fn stick_remote_entity_to(
        &mut self,
        holder: Guid,
        target: Guid,
        holder_radius: f32,
        target_radius: f32,
    ) {
        if !self.remote_sticky_enabled {
            return;
        }
        self.remote_sticky_targets
            .insert(holder, (target, holder_radius, target_radius));
        let known_pose = self.resolve_remote_sticky_target_pose(target);
        if let Some(body) = self.body_store.body_mut(SpatialBodyId::Entity(holder)) {
            body.position_manager.stick_to(target, target_radius);
            if let Some(pose) = known_pose {
                body.position_manager.sticky_handle_update_target(target, pose);
            }
        }
        // No body yet → the index entry alone is kept; the per-slice
        // step lazy-installs once the body appears.
    }

    /// A2-P3 R2 — `unstick_from_object` for a REMOTE entity (retail
    /// per-unpack preamble subset, acclient.c:339518-339519: every
    /// fresh movement message without the sticky bit unsticks — the
    /// wasm KIND_MOTION arm sends `target = 0` through here).
    pub fn unstick_remote_entity(&mut self, holder: Guid) {
        if self.remote_sticky_targets.remove(&holder).is_none() {
            return;
        }
        if let Some(body) = self.body_store.body_mut(SpatialBodyId::Entity(holder)) {
            body.position_manager.unstick();
        }
    }

    /// Retail stores a MoveTo envelope's `run_rate` into the mover's
    /// `motion_interpreter->my_run_rate` (acclient.c:339571 / :339583) —
    /// the rate [`SpatialBody::adjusted_max_speed`] falls back to when the
    /// body is not in RunForward (OpenAC comparison 2026-10-04, D2).
    pub fn set_remote_run_rate(&mut self, guid: Guid, run_rate: f32) {
        if !(run_rate.is_finite() && run_rate > 0.0) {
            return;
        }
        if let Some(body) = self.body_store.body_mut(SpatialBodyId::Entity(guid)) {
            body.my_run_rate = run_rate;
        }
    }

    /// OpenAC comparison 2026-10-04 (remote motion D7) — retail
    /// `SmartBox::DoVectorUpdate` for a REMOTE object (acclient.c:143459-
    /// 143480): `set_velocity` on the remote (the caller has already run the
    /// vector-stamp gate). An upward velocity lifts it off the ground — the
    /// jump ACE broadcasts (Player.cs:954) — and the body then flies its own
    /// arc in [`Self::step_remote_position_managers`] until it lands. Any
    /// upward launch counts, so small hops arc too. No-op unless
    /// [`Self::remote_jump_arc_active`].
    pub fn remote_vector_update(&mut self, guid: Guid, velocity: Vector3, gravity: bool) {
        if !self.remote_jump_arc_active() {
            return;
        }
        if !(velocity.x.is_finite() && velocity.y.is_finite() && velocity.z.is_finite()) {
            return;
        }
        // Wave 4 (critic regression): a take-off from geometry we cannot
        // sample (more than REMOTE_UNKNOWN_FLOOR_M above every sampled
        // floor) lands no lower than the take-off height.
        let Some(start) = self.body_store.body(SpatialBodyId::Entity(guid)).map(|b| b.pose) else {
            return;
        };
        let unsampled_floor = match remote_ground_at(self, &start, start.coords.z + 0.05) {
            Some((z, _)) if start.coords.z - z <= REMOTE_UNKNOWN_FLOOR_M => None,
            _ => Some(start.coords.z),
        };
        let Some(body) = self.body_store.body_mut(SpatialBodyId::Entity(guid)) else {
            return;
        };
        // `calc_acceleration` applies gravity only to a GRAVITY_PS (0x400)
        // object (acclient.c:317787-317813); a body without it would drift
        // in a straight line, which the remote path does not model — keep
        // such a body on the wire-pose path (D7 wave 3, critic issue 5).
        if !gravity {
            return;
        }
        let start_z = body.pose.coords.z;
        let launch = velocity.z > 0.0 && body.remote_arc.is_none();
        body.remote_velocity = velocity;
        if launch {
            body.remote_arc = Some(super::RemoteArc {
                takeoff_z: start_z,
                unsampled_floor,
                elapsed: 0.0,
                max_s: REMOTE_ARC_MAX_S,
            });
            // spawnz: the jump's own arc lands the body; no settle on top.
            body.remote_settle_pending = false;
            // Retail `CMotionInterp::LeaveGround` edge (:344457). The interp
            // queue is kept: it idles while the body is out of contact
            // (:389208) and corrects after the landing.
            self.remote_airborne_changes.push((guid, true));
        }
    }

    /// D7 — a remote body's airborne arc, if it is flying one (diag/tests).
    pub fn remote_arc(&self, guid: Guid) -> Option<super::RemoteArc> {
        self.body_store
            .body(SpatialBodyId::Entity(guid))
            .and_then(|body| body.remote_arc)
    }

    /// spawnz (2026-10-18, `?remoteSettle`) — is a settle still pending for
    /// this remote body (diag/tests)?
    pub fn remote_settle_pending(&self, guid: Guid) -> bool {
        self.body_store
            .body(SpatialBodyId::Entity(guid))
            .is_some_and(|body| body.remote_settle_pending)
    }

    /// spawnz (2026-10-18, `?remoteSettle`, default ON) — drop each floating
    /// remote creature onto the floor the scene holds, the fall retail's own
    /// physics gives it. A body placed from a wire pose without a grounded
    /// contact bit (its CreateObject seed, a hard set) is pending
    /// ([`SpatialBody::remote_settle_pending`]); this decides each pending
    /// body once:
    /// - `eligibility` (the world's PhysicsState / weenie answer) `Never` →
    ///   the request is dropped; `Wait` (hidden, frozen) → kept;
    /// - outdoors only (no settle indoors: an EnvCell floor search reaches
    ///   only the body's own cell), never while airborne, never while an
    ///   interpolation node or the sticky lane owns the body (kept);
    /// - kept until its landblock's terrain, buildings and statics are all in
    ///   the scene ([`Self::landblock_collision_ready`]), so a creature on a
    ///   dock or a porch is not dropped through a floor still streaming in —
    ///   within a cell of the landblock's edge the neighbour's too, and a
    ///   floor the neighbour owns there (a bridge) holds it where it is;
    /// - more than `REMOTE_UNKNOWN_FLOOR_M` above the highest floor
    ///   `remote_ground_at` finds (terrain, building and static floors at or
    ///   below it) and at most `REMOTE_SETTLE_MAX_DROP_M` → it falls from
    ///   rest: the D7 arc (`step_remote_arc`, the retail
    ///   `UpdatePhysicsInternal` parabola) lands it on that floor, with the
    ///   leave-ground / hit-ground edges the rig plays as Falling and the
    ///   landing. Otherwise it stands where it is.
    ///
    /// Retail: the created object is placed with PLACEMENT | SLIDE
    /// (`enter_world`, acclient.c:323441 → :323365); with no contact under it
    /// (`SetPositionInternal` :322586-322614) `calc_acceleration` (:317787)
    /// gives it gravity and `update_object` (:323081) → `UpdatePhysicsInternal`
    /// (:317701) integrates the fall from rest. Not retail: retail only
    /// simulates objects within 96 m of the player (:323114); this settles any
    /// body whose landblock collision is resident. Returns the falls started.
    pub fn start_remote_settles(
        &mut self,
        eligibility: impl Fn(Guid) -> super::RemoteSettleEligibility,
    ) -> usize {
        use super::RemoteSettleEligibility as E;
        if !self.remote_interp_enabled
            || !self.remote_jump_arc_enabled
            || !remote_settle_enabled()
        {
            return 0;
        }
        // (guid, the drop to fall if it falls) for every pending body decided
        // this slice.
        let mut decided: Vec<(Guid, Option<f32>)> = Vec::new();
        for body in self.body_store.bodies.values() {
            let SpatialBodyId::Entity(guid) = body.id else {
                continue;
            };
            if !body.remote_settle_pending {
                continue;
            }
            match eligibility(guid) {
                E::Never => {
                    decided.push((guid, None));
                    continue;
                }
                E::Wait => continue,
                E::Eligible => {}
            }
            if body.remote_arc.is_some() || body.pose.is_indoors() {
                decided.push((guid, None));
                continue;
            }
            if body.position_manager.queue_active()
                || self.remote_sticky_targets.contains_key(&guid)
            {
                continue;
            }
            if !self.landblock_collision_ready(body.pose.landblock_id.0) {
                continue;
            }
            let ceiling = body.pose.coords.z + 0.05;
            let Some((floor, _)) = remote_ground_at(self, &body.pose, ceiling) else {
                continue;
            };
            // A floor the landblock next door owns (a bridge, a dock) that
            // the arc's own-landblock floor search would fall through.
            let Some(next_door) = self.remote_settle_neighbour_floor(&body.pose, ceiling) else {
                continue;
            };
            if next_door.is_some_and(|z| z > floor + 0.05) {
                decided.push((guid, None));
                continue;
            }
            let drop = body.pose.coords.z - floor;
            let falls = drop > REMOTE_UNKNOWN_FLOOR_M && drop <= REMOTE_SETTLE_MAX_DROP_M;
            decided.push((guid, falls.then_some(drop)));
        }
        let mut started = 0;
        for (guid, drop) in decided {
            let Some(body) = self.body_store.body_mut(SpatialBodyId::Entity(guid)) else {
                continue;
            };
            body.remote_settle_pending = false;
            let Some(drop) = drop else {
                continue;
            };
            body.remote_arc = Some(super::RemoteArc {
                takeoff_z: body.pose.coords.z,
                unsampled_floor: None,
                elapsed: 0.0,
                max_s: remote_settle_arc_max_s(drop),
            });
            body.remote_contact_plane = None;
            // Retail `CMotionInterp::LeaveGround` (acclient.c:344457) — the
            // rig plays Falling until the arc's hit-ground edge.
            self.remote_airborne_changes.push((guid, true));
            self.remote_settle_stats.0 += 1;
            self.remote_settle_stats.1 = self.remote_settle_stats.1.max(drop);
            started += 1;
        }
        started
    }

    /// spawnz — `(falls started, highest drop m)` since the last take, for the
    /// wasm's `[remoteSettle]` console line.
    pub fn take_remote_settle_stats(&mut self) -> (usize, f32) {
        std::mem::take(&mut self.remote_settle_stats)
    }

    /// spawnz — the highest building / static floor at or below `ceiling_z`
    /// under `pose` that a NEIGHBOURING landblock owns, for a body within one
    /// land cell (24 m) of its landblock's edge: `remote_ground_at` reads only
    /// the body's own landblock, so a bridge or dock registered next door
    /// would be fallen through. `None` while such a neighbour's collision is
    /// not in the scene yet (wait); `Some(None)` when it holds no floor there.
    fn remote_settle_neighbour_floor(
        &self,
        pose: &WorldPosition,
        ceiling_z: f32,
    ) -> Option<Option<f32>> {
        const REACH_M: f32 = 24.0;
        let (lb_x, lb_y) = pose.landblock_coords();
        let local = pose.coords;
        let g = pose.global_coords();
        let near = |d: i32, v: f32| match d {
            -1 => v < REACH_M,
            1 => v > 192.0 - REACH_M,
            _ => true,
        };
        let mut best: Option<f32> = None;
        for dx in -1i32..=1 {
            for dy in -1i32..=1 {
                if (dx == 0 && dy == 0) || !near(dx, local.x) || !near(dy, local.y) {
                    continue;
                }
                let (nx, ny) = (i32::from(lb_x) + dx, i32::from(lb_y) + dy);
                if !(0..=255).contains(&nx) || !(0..=255).contains(&ny) {
                    continue;
                }
                let neighbour = ((nx as u32) << 24) | ((ny as u32) << 16);
                if !self.landblock_collision_ready(neighbour) {
                    return None;
                }
                let statics = self
                    .statics_physics_bsp
                    .get(&neighbour)
                    .and_then(|list| highest_static_floor(list, g.x, g.y, ceiling_z))
                    .map(|(z, _)| z);
                let building = super::highest_floor_z_under(
                    self.building_triangles_for_landblock(neighbour),
                    g.x,
                    g.y,
                    ceiling_z,
                );
                for z in [statics, building].into_iter().flatten() {
                    best = Some(best.map_or(z, |b| b.max(z)));
                }
            }
        }
        Some(best)
    }

    /// D5 — what the remote MoveTo pump needs from a remote body: its pose,
    /// its own walkable contact (retail `transient_state & 1`, the
    /// `MoveToManager::UseTime` gate acclient.c:346024) and whether its
    /// interpolation queue is active.
    pub fn remote_moveto_view(&self, guid: Guid) -> Option<(WorldPosition, bool, bool)> {
        let body = self.body_store.body(SpatialBodyId::Entity(guid))?;
        let on_contact = body.remote_arc.is_none() && body.last_wire_contact != Some(false);
        Some((body.pose, on_contact, body.position_manager.queue_active()))
    }

    /// D5 — install this slice's remote MoveTo state: `moving_to` is
    /// `IsMovingTo()` (keep_heading), `drive` the steer (None = no steer),
    /// `snap_heading` a HandleTurnToHeading arrival snap (acclient.c:345746).
    pub fn set_remote_moveto(
        &mut self,
        guid: Guid,
        moving_to: bool,
        drive: Option<super::RemoteMoveToDrive>,
        snap_heading: Option<f32>,
    ) {
        let Some(body) = self.body_store.body_mut(SpatialBodyId::Entity(guid)) else {
            return;
        };
        body.remote_moving_to = moving_to;
        body.remote_moveto = drive;
        if let Some(heading) = snap_heading {
            body.pose.rotation = holtburger_common::Quaternion::from_heading(heading);
            let pose = body.pose;
            self.remote_sticky_stepped.insert(guid);
            self.remote_stepped_poses.insert(guid, pose);
        }
    }

    /// R3 moveto-4 (2026-10-08 follow-ups) — record the motion a remote
    /// body's MoveToManager node now holds (`motion` = the full
    /// MotionCommand of its last `_DoMotion`, `0` = stopped / no directive;
    /// `MoveToManager::node_motion` in holtburger-core). A CHANGE is pushed
    /// as a phase edge for the remote rig's animation: retail plays the
    /// node's motion on the mover's own interp (`BeginTurnToHeading`
    /// acclient.c:345489-345507, `BeginMoveForward` :345371-345425,
    /// `BeginNextNode` arrival → `StopCompletely` :345521-345545). An
    /// unchanged motion records nothing, so a steady chase costs nothing;
    /// a guid with no body is ignored.
    pub fn note_remote_moveto_motion(&mut self, guid: Guid, motion: u32) {
        self.note_remote_moveto_motion_speed(guid, motion, 1.0);
    }

    /// MoveTo refactor phase E (2026-10-10) — [`Self::note_remote_moveto_motion`]
    /// with the speed the rig plays the node motion at: retail plays the
    /// node on the mover's own interp at its interpreted speed
    /// (`change_cycle_speed` — framerate × speed, acclient.c:340968), so a
    /// charge (`params.speed 1.5` × the run rate) runs its cycle that much
    /// faster. A change of either records an edge.
    pub fn note_remote_moveto_motion_speed(&mut self, guid: Guid, motion: u32, speed: f32) {
        let Some(body) = self.body_store.body_mut(SpatialBodyId::Entity(guid)) else {
            return;
        };
        let speed = if speed.is_finite() && speed > 0.0 { speed } else { 1.0 };
        if body.remote_moveto_motion == motion
            && (motion == 0 || (body.remote_moveto_speed - speed).abs() < 1e-3)
        {
            return;
        }
        body.remote_moveto_motion = motion;
        body.remote_moveto_speed = speed;
        self.remote_moveto_phase_changes.push((guid, motion, speed));
    }

    /// R3 moveto-4 — the remote body's current MoveTo node motion (diag/tests).
    pub fn remote_moveto_motion(&self, guid: Guid) -> u32 {
        self.body_store
            .body(SpatialBodyId::Entity(guid))
            .map_or(0, |body| body.remote_moveto_motion)
    }

    /// D5 — best-known live pose of a MoveTo target (the same resolution
    /// the remote sticky lane uses: the target's own body, the local
    /// player's body, then the wire-fed pose).
    pub fn remote_target_pose(&self, target: Guid) -> Option<WorldPosition> {
        self.resolve_remote_sticky_target_pose(target)
    }

    /// A2-P3 R2 — a REMOTE entity's current sticky target (diag/tests).
    pub fn remote_sticky_target(&self, holder: Guid) -> Option<Guid> {
        self.remote_sticky_targets.get(&holder).map(|&(target, _, _)| target)
    }

    // === A2-P3 (2026-06-12, W3+ S9) — LOCAL-player sticky surface. =======
    //
    // Gate-at-entry: every caller checks
    // [`crate::spatial::position_manager::USE_STICKY_MANAGER`] before
    // installing (`movement/system.rs` step/unstick, native
    // `client/simulation.rs` Invalid arm, wasm `lib.rs` UpdateMotion
    // arm), so with the const off `local_sticky_target` stays `None`
    // and every method here is an inert compare — byte-identical.

    /// The LOCAL player's spatial body, if registered.
    fn local_player_body_mut(&mut self) -> Option<&mut SpatialBody> {
        self.body_store
            .bodies
            .values_mut()
            .find(|body| matches!(body.id, SpatialBodyId::LocalPlayer(_)))
    }

    /// `CPhysicsObj::stick_to_object` for the LOCAL player
    /// (acclient.c:319725-319763 — retail resolves radius/height from
    /// the target's `CPartArray`, else `0.0`). COMBAT-RADII
    /// (2026-07-28): callers now resolve `target_radius` through
    /// [`crate::WorldState::combat_sticky_radius`] (Setup `.radius` ×
    /// obj scale), so the caller-passed value IS retail's
    /// `CPartArray::GetRadius`; `?combatRadii=off` passes `0.0` →
    /// `StickyManager::
    /// StickTo` (:388665-388690). Seeds the pose stash immediately when
    /// the target's pose is already known (`entity_poses`) — the
    /// explicit-feed replacement for retail's TargetManager
    /// registration (spec S9 §3 R1 step 2 deviation note).
    pub fn stick_local_player_to(&mut self, target: Guid, target_radius: f32) {
        let known_pose = self.entity_poses.get(&target).copied();
        if let Some(body) = self.local_player_body_mut() {
            body.position_manager.stick_to(target, target_radius);
            if let Some(pose) = known_pose {
                body.position_manager.sticky_handle_update_target(target, pose);
            }
            self.local_sticky_target = Some(target);
        }
    }

    /// `unstick_from_object` for the LOCAL player (retail unstick
    /// sites: `CMotionInterp::MotionDone` one-shot pop
    /// acclient.c:343659, the per-unpack preamble :339518-339519).
    /// Returns `true` when sticky was actually active — the ACE
    /// `ClearTarget → cancel_moveto` signal for the owner.
    pub fn unstick_local_player(&mut self) -> bool {
        if self.local_sticky_target.is_none() {
            return false;
        }
        self.local_sticky_target = None;
        self.local_player_body_mut()
            .map(|body| body.position_manager.unstick())
            .unwrap_or(false)
    }

    /// The LOCAL player's current sticky target (diag + feed routing).
    pub fn local_sticky_target(&self) -> Option<Guid> {
        self.local_sticky_target
    }

    /// Melee lane (2026-10-18, `?stickyLiveTarget`) — the LOCAL sticky
    /// target's live body pose: the `m_position` retail's
    /// `StickyManager::adjust_offset` reads every frame
    /// (`GetObjectA(target_id)`, acclient.c:388544-388547; see
    /// [`USE_STICKY_LIVE_TARGET`]). For a remote target that is the body the
    /// spine moves and the client draws. `None` when the switch is off,
    /// nothing is stuck, or the target has no body here — retail then uses
    /// its last `target_position`, which is our fed stash.
    fn local_sticky_live_target(&self) -> Option<(Guid, WorldPosition)> {
        if !self.sticky_live_target_enabled {
            return None;
        }
        let target = self.local_sticky_target?;
        self.body_store
            .body(SpatialBodyId::Entity(target))
            .map(|body| (target, body.pose))
    }

    /// A3-D3 driver (M4.1) — whether the LOCAL player's
    /// position-manager interpolation queue is active (retail
    /// `CPhysicsObj::IsInterpolating`, the MoveTo driver's
    /// stall-bookkeeping gate acclient.c:345657/:345770). `false` when
    /// no local body exists.
    pub fn local_player_is_interpolating(&self) -> bool {
        self.body_store
            .bodies
            .values()
            .find(|body| matches!(body.id, SpatialBodyId::LocalPlayer(_)))
            .map(|body| body.position_manager.is_interpolating())
            .unwrap_or(false)
    }

    /// Minimal TargetManager-subset pose feed (spec S9 §3 L1 step 4;
    /// retail `PositionManager::HandleUpdateTarget` →
    /// `StickyManager::HandleUpdateTarget`, acclient.c:388691-388720).
    /// Routed from [`Self::update_entity`] (native handlers) and the
    /// wasm `PublicUpdatePosition` arm. No-op unless `guid` IS the
    /// local sticky target.
    pub fn sticky_pose_feed(&mut self, guid: Guid, pose: WorldPosition) {
        if self.local_sticky_target != Some(guid) {
            return;
        }
        if let Some(body) = self.local_player_body_mut() {
            body.position_manager.sticky_handle_update_target(guid, pose);
        }
    }

    /// One per-frame LOCAL sticky slice: timeout tick (retail
    /// `PositionManager::UseTime` runs sticky's `UseTime` each frame,
    /// acclient.c:388283) then `adjust_offset` applied to the CURRENT
    /// working pose `current` (threaded by the caller — never the stale
    /// `body.pose`, spec S9 §3 L3 step 2; this is why the airborne
    /// integrator-freeze hazard does not apply). NO contact gate —
    /// retail sticky has none (acclient.c:388519-388601).
    pub fn step_local_sticky(
        &mut self,
        current: WorldPosition,
        quantum: f32,
        max_speed: f32,
    ) -> LocalStickyStep {
        // COMBAT-RADII reachability probe — bumped BEFORE the
        // early-outs and outside the enable gate.
        self.note_combat_radii_eval();
        let local_part_radius = self.local_player_part_radius();
        if self.local_sticky_target.is_none() {
            return LocalStickyStep::Inactive;
        }
        let live_target = self.local_sticky_live_target();
        let Some(body) = self
            .body_store
            .bodies
            .values_mut()
            .find(|body| matches!(body.id, SpatialBodyId::LocalPlayer(_)))
        else {
            return LocalStickyStep::Inactive;
        };
        if body.position_manager.sticky_use_time(quantum) {
            self.local_sticky_target = None;
            return LocalStickyStep::TimedOut;
        }
        if let Some((target, pose)) = live_target {
            body.position_manager.sticky_refresh_live_target(target, pose);
        }
        // COMBAT-RADII (2026-07-28) — `my_radius` is retail's
        // `CPartArray::GetRadius` on the STICKING object
        // (`setup->radius * scale.z`, acclient.c:325382-325384). The
        // player's Setup `0x0200_0001` ships `.radius = 0.6788225` at
        // `scale.z = 1.0` (transition::PLAYER_PART_RADIUS — NOT the
        // hand-tuned 0.4 PLAYER_CAPSULE_RADIUS). `?combatRadii=off`
        // returns the pre-fix `0.0` CPartArray-null fallback
        // (:319756-319763).
        let my_radius = local_part_radius;
        match body
            .position_manager
            .step_sticky_pose(current, my_radius, max_speed, quantum)
        {
            Some(pose) => LocalStickyStep::Stepped(pose),
            // Target pose not fed yet — retail-accurate `Initialized`
            // no-op (acclient.c:388691-388720).
            None => LocalStickyStep::Inactive,
        }
    }

    /// Physics deep-dive 2026-06-01 (gap 4, opt-in) — advance the faithful
    /// retail force-position interpolator for one physics frame, mutating
    /// `body.pose` toward the installed forced target via the retail
    /// `adjust_offset` easing curve (see
    /// [`super::RetailForcePositionInterpolator::step`]).
    ///
    /// This is the per-frame half of the [`USE_RETAIL_INTERPOLATE`] path.
    /// It is a NO-OP when:
    /// - the flag is `false` (shipped single-step path is in effect), or
    /// - no interpolation target is installed on the body, or
    /// - the body does not exist.
    ///
    /// `quantum` is the frame `dt` in seconds. `max_speed` should be the
    /// player's `get_adjusted_max_speed() * 2.0`
    /// (`run_rate * 4.0 * 2.0`); pass `0.0` to let the interpolator floor
    /// to `MAX_INTERPOLATED_VELOCITY` (7.5 m/s). `on_contact` mirrors
    /// `TransientStateFlags.Contact`.
    ///
    /// Returns the per-frame [`InterpStep`] outcome (`Idle` when nothing
    /// happened) plus the drain's emitted commands — already applied to
    /// the BODY here; the state layer routes `SetVelocity` into the
    /// player's split velocity store for the local body
    /// (`WorldState::step_local_force_position`, dossier A F8).
    pub fn step_force_position_interpolation(
        &mut self,
        body_id: SpatialBodyId,
        quantum: f32,
        max_speed: f32,
        on_contact: bool,
    ) -> (InterpStep, Vec<InterpolationCommand>) {
        if !USE_RETAIL_INTERPOLATE {
            return (InterpStep::Idle, Vec::new());
        }
        let Some(body) = self.body_store.body_mut(body_id) else {
            return (InterpStep::Idle, Vec::new());
        };
        if !body.position_manager.is_interpolating() {
            return (InterpStep::Idle, Vec::new());
        }
        let (outcome, commands) =
            body.position_manager
                .step_force_position(body.pose, quantum, max_speed, on_contact);
        // A2-P1: apply the queue drain's physics side effects (retail
        // `UseTime` calls SetPositionSimple/set_velocity directly,
        // acclient.c:389320-389368). Empty on the default-off legacy path.
        for command in &commands {
            match *command {
                InterpolationCommand::SetPosition(pos) => body.pose = pos,
                InterpolationCommand::SetVelocity(v) => body.velocity = v,
            }
        }
        match outcome {
            InterpStep::Progressed { pose } | InterpStep::Completed { pose } => {
                body.pose = pose;
            }
            // Failed leaves the working pose where it was (the queue path
            // recovers via the next drain's blipto); Idle is unreachable
            // here (we checked is_interpolating above).
            InterpStep::Failed { .. } | InterpStep::Idle => {}
        }
        (outcome, commands)
    }

    pub fn retire_authoritative_body(&mut self, body_id: SpatialBodyId) -> Option<SpatialBody> {
        self.body_store.remove_body(body_id)
    }

    #[cfg(test)]
    pub(super) fn upsert_runtime_body_snapshot(
        &mut self,
        body_id: SpatialBodyId,
        pose: WorldPosition,
        velocity: Vector3,
        omega: Vector3,
        motion_state: Option<EntityMotionSnapshot>,
        now: Instant,
    ) {
        let mut body = self
            .body_store
            .remove_body(body_id)
            .unwrap_or_else(|| SpatialBody::new(body_id, pose, now));

        body.authoritative_pose = Some(pose);
        body.pose = pose;
        body.velocity = velocity;
        body.omega = omega;
        body.set_motion_state(motion_state);
        body.sampling.mode = SpatialSampleMode::AuthoritativeOnly;
        body.sampling.last_authoritative_update = now;
        body.sampling.last_derived_at = now;

        self.body_store.register_body(body);
    }

    #[cfg(test)]
    pub(super) fn seed_authoritative_body_snapshot(
        &mut self,
        body_id: SpatialBodyId,
        pose: WorldPosition,
        velocity: Vector3,
        omega: Vector3,
        motion_state: Option<EntityMotionSnapshot>,
        now: Instant,
    ) {
        self.upsert_runtime_body_snapshot(body_id, pose, velocity, omega, motion_state, now);
    }

    fn set_body_motion_state(
        &mut self,
        body_id: SpatialBodyId,
        motion_state: Option<EntityMotionSnapshot>,
    ) {
        let Some(body) = self.body_store.body_mut(body_id) else {
            return;
        };

        body.set_motion_state(motion_state);
    }

    pub fn update_runtime_body_motion_state(
        &mut self,
        body_id: SpatialBodyId,
        motion_state: Option<EntityMotionSnapshot>,
    ) {
        self.set_body_motion_state(body_id, motion_state);
    }

    fn reset_body_from_authority(
        &mut self,
        body_id: SpatialBodyId,
        pose: WorldPosition,
        now: Instant,
        clear_kinematics: bool,
    ) {
        let body = self
            .body_store
            .bodies
            .entry(body_id)
            .or_insert_with(|| SpatialBody::new(body_id, pose, now));

        body.authoritative_pose = Some(pose);
        body.pose = pose;
        if clear_kinematics {
            body.velocity = Vector3::zero();
            body.omega = Vector3::zero();
            body.motion_state = None;
        }
        body.sampling.last_authoritative_update = now;
        body.sampling.last_derived_at = now;
        body.sampling.mode = SpatialSampleMode::AuthoritativeOnly;
    }

    pub fn apply_runtime_body_pose(
        &mut self,
        body_id: SpatialBodyId,
        pose: WorldPosition,
        sample_mode: SpatialSampleMode,
    ) -> bool {
        let Some(body) = self.body_store.body_mut(body_id) else {
            return false;
        };

        body.pose = pose;
        body.sampling.mode = sample_mode;
        true
    }

    pub fn apply_runtime_body_contact(
        &mut self,
        body_id: SpatialBodyId,
        contact: ContactState,
    ) -> bool {
        let Some(body) = self.body_store.body_mut(body_id) else {
            return false;
        };

        body.contact = contact;
        true
    }

    pub fn apply_solved_runtime_body_kinematics(&mut self, solved: &SolvedBodyKinematics) -> bool {
        let Some(body) = self.body_store.body_mut(solved.body_id) else {
            return false;
        };

        body.pose = solved.pose;
        body.velocity = solved.velocity;
        body.omega = solved.omega;
        body.contact = solved.contact;
        body.sampling.mode = sample_mode_for_projection_state(
            solved.projection_state,
            solved.velocity,
            solved.omega,
        );
        true
    }

    pub fn apply_forced_reposition_reset(
        &mut self,
        body_id: SpatialBodyId,
        pose: WorldPosition,
        now: Instant,
    ) {
        self.reset_body_from_authority(body_id, pose, now, true);
        if let Some(body) = self.body_store.body_mut(body_id) {
            body.sampling.mode = SpatialSampleMode::Suspended;
        }
    }

    pub fn suspend_runtime_bodies(&mut self, now: Instant) {
        for body in self.body_store.bodies.values_mut() {
            if let Some(authoritative_pose) = body.authoritative_pose {
                // spawnz: a remote put back on its wire pose may float again.
                if matches!(body.id, SpatialBodyId::Entity(_))
                    && body.remote_arc.is_none()
                    && body.pose.coords != authoritative_pose.coords
                {
                    body.remote_settle_pending = true;
                }
                body.pose = authoritative_pose;
            }
            body.sampling.mode = SpatialSampleMode::Suspended;
            body.sampling.last_derived_at = now;
        }
    }

    /// 2026-10-07 — the copy behind holtburger-web's per-tick
    /// `collision_scene` shadow (session/commands/movement.rs), which serves
    /// the camera sweeps, the viewer-cell resolve, the terrain-height clamp and
    /// the cell-space clip. Every one of those readers touches only the
    /// `Arc`-shared geometry tables (plus the small door maps and diag
    /// counters, which are still cloned), never the per-entity state — yet a
    /// plain `clone()` deep-copied that state every frame: the landblock →
    /// entity index, every entity pose, every sampled body (each with its
    /// PositionManager), the remote-motion maps and the sky descriptor. They
    /// are moved out for the duration of the clone and moved straight back,
    /// so the view gets them EMPTY. Any field added later is cloned exactly as
    /// before (the derive), so this can only ever leave out the fields named
    /// here.
    pub fn collision_view(&mut self) -> Self {
        let landblock_map = std::mem::take(&mut self.landblock_map);
        let entity_poses = std::mem::take(&mut self.entity_poses);
        let bodies = std::mem::take(&mut self.body_store.bodies);
        let remote_stepped_poses = std::mem::take(&mut self.remote_stepped_poses);
        let remote_airborne_changes = std::mem::take(&mut self.remote_airborne_changes);
        let remote_moveto_phase_changes = std::mem::take(&mut self.remote_moveto_phase_changes);
        let remote_movers = std::mem::take(&mut self.remote_movers);
        let remote_sticky_targets = std::mem::take(&mut self.remote_sticky_targets);
        let remote_sticky_stepped = std::mem::take(&mut self.remote_sticky_stepped);
        let sky_desc = self.sky_desc.take();
        let view = self.clone();
        self.landblock_map = landblock_map;
        self.entity_poses = entity_poses;
        self.body_store.bodies = bodies;
        self.remote_stepped_poses = remote_stepped_poses;
        self.remote_airborne_changes = remote_airborne_changes;
        self.remote_moveto_phase_changes = remote_moveto_phase_changes;
        self.remote_movers = remote_movers;
        self.remote_sticky_targets = remote_sticky_targets;
        self.remote_sticky_stepped = remote_sticky_stepped;
        self.sky_desc = sky_desc;
        view
    }

    pub fn update_entity(&mut self, guid: Guid, old_lb: Guid, pose: WorldPosition) {
        let new_lb = landblock_key(pose.landblock_id);
        let old_lb = landblock_key(old_lb);
        if old_lb != new_lb
            && let Some(set) = self.landblock_map.get_mut(&old_lb)
        {
            set.remove(&guid);
        }
        self.landblock_map.entry(new_lb).or_default().insert(guid);
        self.entity_poses.insert(guid, pose);
        // A2-P3: minimal TargetManager-subset feed — every native
        // entity-pose mutation site funnels through here
        // (state/mutations.rs, liveness.rs, types.rs callers), so the
        // local sticky target's live pose stays fed. One inert compare
        // when no sticky is active (always, with USE_STICKY_MANAGER off).
        self.sticky_pose_feed(guid, pose);
    }

    pub fn remove_entity(&mut self, guid: Guid, lb: Guid) {
        if let Some(set) = self.landblock_map.get_mut(&landblock_key(lb)) {
            set.remove(&guid);
        }
        self.entity_poses.remove(&guid);
        // A2-P3 R2: drop a despawned holder's sticky index entry (a
        // body-less entry would otherwise linger — the 1.0 s timeout
        // only ticks on steppable bodies). A removed TARGET needs no
        // sweep: its holders just stop resolving a pose (retail
        // `Initialized` no-op) until their own timeout clears them.
        self.remote_sticky_targets.remove(&guid);
    }

    pub fn get_in_landblock(&self, lb: Guid) -> Option<&HashSet<Guid>> {
        self.landblock_map.get(&landblock_key(lb))
    }

    /// Every entity in the player's landblock and its 8 neighbours.
    ///
    /// Rust review 2026-08-03 — this used to be dead on real data, twice over:
    ///
    /// 1. `landblock_map` was keyed by whatever `pose.landblock_id` held, and
    ///    that is the FULL ObjCellID, not the landblock: outdoor poses carry a
    ///    derived cell in the low word (`WorldPosition::normalize_outdoor_cell`,
    ///    holtburger-common/src/position.rs:105-112, e.g. `0x3419_0003`) and
    ///    indoor poses carry the EnvCell stab (`>= 0x0100`). So the "same
    ///    landblock" bucket was really a "same 24 m cell" bucket.
    /// 2. The 3x3 neighbour scan built its keys as `(x << 24) | (y << 16) |
    ///    0xFFFF`. `0xFFFF` is the legacy block-only placeholder
    ///    (position.rs:199) and is never a real cell id, so NONE of the eight
    ///    neighbour lookups could ever hit. The whole loop was unreachable.
    ///
    /// The in-tree tests did not catch it because they all fed synthetic
    /// `0x____FFFF` landblock ids, which is the one input shape that makes the
    /// broken key work — a test that could not fail on production data.
    ///
    /// Both the map keys and the queries are now masked to the landblock
    /// (`& 0xFFFF_0000`). The x/y bound is also `0..=0xFE`, the real AC
    /// landblock range: the old `nx > 0` dropped column/row 0 outright.
    pub fn get_nearby_entities(&self, lb: Guid) -> HashSet<Guid> {
        let mut nearby = HashSet::new();

        let x = (lb >> 24) & 0xFF;
        let y = (lb >> 16) & 0xFF;

        for dx in -1..=1i32 {
            for dy in -1..=1i32 {
                let nx = x as i32 + dx;
                let ny = y as i32 + dy;
                if (0..=0xFE).contains(&nx) && (0..=0xFE).contains(&ny) {
                    let neighbor_lb = ((nx as u32) << 24) | ((ny as u32) << 16);
                    if let Some(set) = self.landblock_map.get(&Guid(neighbor_lb)) {
                        for &guid in set {
                            nearby.insert(guid);
                        }
                    }
                }
            }
        }

        nearby
    }

    pub fn get_entities_in_range(&self, pos: &WorldPosition, radius: f32) -> Vec<Guid> {
        if pos.landblock_id == Guid::NULL || radius < 0.0 {
            return Vec::new();
        }

        self.get_nearby_entities(pos.landblock_id)
            .into_iter()
            .filter(|guid| {
                self.entity_poses
                    .get(guid)
                    .is_some_and(|candidate| pos.distance_to(candidate) <= radius)
            })
            .collect()
    }
}

// ------------------------------------------------------------------
// Phase 5 PView port (2026-05-25) helpers — screen-space portal-
// polygon projection + clipping. Free functions, pure math, fully
// covered by unit tests in spatial::tests. Mirrors retail
// `PView::GetClip` / `OtherPortalClip` shape.
// ------------------------------------------------------------------

/// Project a 3D polygon through a column-major 4×4 MVP to NDC.
/// Returns the 2D NDC vertices (x/w, y/w).
///
/// Clips the polygon against the near plane in homogeneous clip
/// space BEFORE perspective divide (Sutherland-Hodgman against the
/// half-space `z + w >= 0`, the standard OpenGL/Three.js near
/// plane). This handles polygons that straddle the camera near
/// plane — vertices with `w <= 0` would otherwise produce
/// degenerate divide-by-zero or sign-flipped NDC coordinates. After
/// near-plane clipping every surviving vertex has `z + w >= 0`,
/// guaranteeing `w > 0` for normal frustums so the perspective
/// divide is safe.
///
/// Returns an empty vec if the polygon is fully behind the near
/// plane (no vertices survive clipping).
///
/// 2026-05-25: replaces the earlier "skip if any vertex has
/// w <= 1e-6" early-return that wholesale dropped portals when the
/// camera was near a doorway — that was the Phase 5 PView "Known
/// scope gap" #1 in `docs/cell-portal-method.md`.
pub fn pview_project_polygon(
    verts: &[Vector3],
    mvp: &[f32; 16],
) -> Vec<[f32; 2]> {
    if verts.len() < 3 {
        return Vec::new();
    }
    // Pass 1: lift each Vector3 to clip-space (x, y, z, w) via the
    // column-major MVP. m[col*4 + row] convention.
    let mut clip: Vec<[f32; 4]> = Vec::with_capacity(verts.len());
    for v in verts {
        let x = mvp[0] * v.x + mvp[4] * v.y + mvp[8] * v.z + mvp[12];
        let y = mvp[1] * v.x + mvp[5] * v.y + mvp[9] * v.z + mvp[13];
        let z = mvp[2] * v.x + mvp[6] * v.y + mvp[10] * v.z + mvp[14];
        let w = mvp[3] * v.x + mvp[7] * v.y + mvp[11] * v.z + mvp[15];
        clip.push([x, y, z, w]);
    }

    // Pass 2: Sutherland-Hodgman clip against the near plane
    // half-space `z + w >= 0`. For each edge prev→curr emit:
    //   - both inside: curr
    //   - prev outside, curr inside: intersection, then curr
    //   - prev inside, curr outside: intersection
    //   - both outside: nothing
    // Intersection along the edge with parameter
    //   t = (prev.z + prev.w) / ((prev.z + prev.w) - (curr.z + curr.w))
    // applied componentwise on (x, y, z, w).
    let clipped = pview_clip_against_near_plane(&clip);
    if clipped.is_empty() {
        return Vec::new();
    }

    // Pass 3: perspective divide. After near-plane clipping w > 0
    // for any normal frustum (since z >= -w). Guard against
    // pathological w == 0 anyway.
    let mut out = Vec::with_capacity(clipped.len());
    for c in &clipped {
        let w = c[3];
        if w.abs() < 1e-12 {
            // Degenerate (camera origin coincides with vertex).
            // Treat as behind-clip and bail.
            return Vec::new();
        }
        out.push([c[0] / w, c[1] / w]);
    }
    out
}

/// Sutherland-Hodgman near-plane clip in homogeneous clip space.
/// Treats `subject` as a polygon (any winding). Clips against the
/// half-space `z + w >= 0` (OpenGL/Three.js near plane convention).
/// Returns the clipped polygon's clip-space vertices or empty if
/// the whole polygon is behind the near plane.
fn pview_clip_against_near_plane(subject: &[[f32; 4]]) -> Vec<[f32; 4]> {
    let n = subject.len();
    if n < 3 {
        return Vec::new();
    }
    let inside = |v: &[f32; 4]| -> bool { v[2] + v[3] >= 0.0 };
    let intersect = |a: &[f32; 4], b: &[f32; 4]| -> [f32; 4] {
        // a's signed distance to plane: a.z + a.w.
        // Parameterize t along a→b where (1-t)*a + t*b lands on
        // the plane.
        let da = a[2] + a[3];
        let db = b[2] + b[3];
        let denom = da - db;
        // If parallel (rare), fall back to a — caller logic stays
        // consistent (we already know one side; intersection is
        // numerically nearby).
        let t = if denom.abs() < 1e-12 {
            0.0
        } else {
            da / denom
        };
        [
            a[0] + t * (b[0] - a[0]),
            a[1] + t * (b[1] - a[1]),
            a[2] + t * (b[2] - a[2]),
            a[3] + t * (b[3] - a[3]),
        ]
    };

    let mut output: Vec<[f32; 4]> = Vec::with_capacity(n + 2);
    for i in 0..n {
        let curr = subject[i];
        let prev = subject[(i + n - 1) % n];
        let curr_in = inside(&curr);
        let prev_in = inside(&prev);
        if curr_in {
            if !prev_in {
                output.push(intersect(&prev, &curr));
            }
            output.push(curr);
        } else if prev_in {
            output.push(intersect(&prev, &curr));
        }
    }
    output
}

/// Sutherland-Hodgman polygon vs convex-polygon clip. Treats `clip`
/// as a CCW convex polygon (the NDC viewport is CCW, recursively-
/// clipped polygons inherit that). `subject` is the polygon being
/// clipped; can be any winding. Returns the clipped polygon or empty
/// if completely outside.
pub fn pview_clip_polygon_against_polygon(
    subject: &[[f32; 2]],
    clip: &[[f32; 2]],
) -> Vec<[f32; 2]> {
    if clip.len() < 3 || subject.is_empty() {
        return Vec::new();
    }
    let mut output: Vec<[f32; 2]> = subject.to_vec();
    for i in 0..clip.len() {
        if output.is_empty() {
            break;
        }
        let input = std::mem::take(&mut output);
        let edge_a = clip[i];
        let edge_b = clip[(i + 1) % clip.len()];
        let len = input.len();
        for j in 0..len {
            let curr = input[j];
            let prev = input[(j + len - 1) % len];
            let curr_in = pview_is_inside_edge(curr, edge_a, edge_b);
            let prev_in = pview_is_inside_edge(prev, edge_a, edge_b);
            if curr_in {
                if !prev_in {
                    output.push(pview_line_intersect(prev, curr, edge_a, edge_b));
                }
                output.push(curr);
            } else if prev_in {
                output.push(pview_line_intersect(prev, curr, edge_a, edge_b));
            }
        }
    }
    output
}

/// Inside iff to the LEFT of edge a→b (CCW convention).
fn pview_is_inside_edge(p: [f32; 2], a: [f32; 2], b: [f32; 2]) -> bool {
    let cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    cross >= 0.0
}

/// 2D line-segment intersection (p1→p2 vs p3→p4). Returns p2 if
/// segments are parallel (degenerate, caller checks). Used by
/// Sutherland-Hodgman to compute the clipped polygon's edge crossing.
fn pview_line_intersect(
    p1: [f32; 2],
    p2: [f32; 2],
    p3: [f32; 2],
    p4: [f32; 2],
) -> [f32; 2] {
    let d = (p1[0] - p2[0]) * (p3[1] - p4[1]) - (p1[1] - p2[1]) * (p3[0] - p4[0]);
    if d.abs() < 1e-9 {
        return p2;
    }
    let t = ((p1[0] - p3[0]) * (p3[1] - p4[1]) - (p1[1] - p3[1]) * (p3[0] - p4[0]))
        / d;
    [
        p1[0] + t * (p2[0] - p1[0]),
        p1[1] + t * (p2[1] - p1[1]),
    ]
}

#[cfg(test)]
mod dericost_dynamic_bsp_tests {
    use super::*;
    use crate::spatial::FLOOR_Z;
    use holtburger_common::Quaternion;
    use holtburger_dat::physics::{BspLeaf, BspNode, ResolvedPolygon};

    fn make_poly(verts: Vec<Vector3>) -> ResolvedPolygon {
        let plane =
            ResolvedPolygon::make_plane(&verts).expect("non-degenerate polygon");
        ResolvedPolygon {
            num_points: verts.len(),
            vertices: verts,
            plane,
        }
    }

    fn make_test_container_bsp(origin: Vector3, door_open: bool) -> CellPhysicsBsp {
        let mut polys = HashMap::new();
        let hw = 1.176;
        let hl = 2.949;
        let floor_z = 0.162;
        let roof_z = 2.591;

        polys.insert(
            1u16,
            make_poly(vec![
                Vector3::new(-hw, -hl, floor_z),
                Vector3::new(hw, -hl, floor_z),
                Vector3::new(hw, hl, floor_z),
                Vector3::new(-hw, hl, floor_z),
            ]),
        );
        let ext_hw = 1.219;
        let ext_hl = 3.029;
        polys.insert(
            2u16,
            make_poly(vec![
                Vector3::new(-ext_hw, -ext_hl, roof_z),
                Vector3::new(ext_hw, -ext_hl, roof_z),
                Vector3::new(ext_hw, ext_hl, roof_z),
                Vector3::new(-ext_hw, ext_hl, roof_z),
            ]),
        );
        polys.insert(
            3u16,
            make_poly(vec![
                Vector3::new(-hw, -hl, floor_z),
                Vector3::new(-hw, hl, floor_z),
                Vector3::new(-hw, hl, roof_z),
                Vector3::new(-hw, -hl, roof_z),
            ]),
        );
        polys.insert(
            4u16,
            make_poly(vec![
                Vector3::new(hw, hl, floor_z),
                Vector3::new(hw, -hl, floor_z),
                Vector3::new(hw, -hl, roof_z),
                Vector3::new(hw, hl, roof_z),
            ]),
        );
        polys.insert(
            5u16,
            make_poly(vec![
                Vector3::new(-hw, hl, floor_z),
                Vector3::new(hw, hl, floor_z),
                Vector3::new(hw, hl, roof_z),
                Vector3::new(-hw, hl, roof_z),
            ]),
        );
        if door_open {
            let y_sill = -hl;
            let y_ground = -hl - 0.85;
            polys.insert(
                6u16,
                make_poly(vec![
                    Vector3::new(-hw, y_ground, 0.0),
                    Vector3::new(hw, y_ground, 0.0),
                    Vector3::new(hw, y_sill, floor_z),
                    Vector3::new(-hw, y_sill, floor_z),
                ]),
            );
        } else {
            polys.insert(
                6u16,
                make_poly(vec![
                    Vector3::new(hw, -hl, floor_z),
                    Vector3::new(-hw, -hl, floor_z),
                    Vector3::new(-hw, -hl, roof_z),
                    Vector3::new(hw, -hl, roof_z),
                ]),
            );
        }

        let mut ids: Vec<u16> = polys.keys().copied().collect();
        ids.sort_unstable();
        CellPhysicsBsp {
            tree: BspNode::Leaf(BspLeaf {
                index: 0,
                solid: 0,
                sphere: None,
                poly_ids: ids,
            }),
            polys,
            origin,
            orientation: Quaternion::identity(),
            scale: 1.0,
        }
    }

    #[test]
    fn dericost_upsert_registers_bit15_cells_without_clamping_to_2039() {
        let mut scene = SpatialScene::new();
        let guid = 0x5500_0001;
        let lb_high = 0x0203_8000;
        let origin = Vector3::new(2.0 * 192.0 + 50.0, DERICOST_Y_OFFSET + 3.0 * 192.0 + 60.0, 10.0);

        scene.upsert_dynamic_building_bsp(guid, lb_high, make_test_container_bsp(origin, true));

        // gx = floor(434 / 24) = 18 (lb_x=2, cell_x=2)
        // gy = floor(636 / 24) = 26 (lb_y=3, cell_y=2) -> 2*8 + 2 + 1 = 0x13
        let expected_cell = 0x0203_8013;
        assert!(
            !scene.cell_static_physics_bsp(expected_cell).is_empty(),
            "Dericost bit-15 cell {expected_cell:#010x} must be populated"
        );
        assert!(
            scene.cell_static_physics_bsp(0x02FE_0008).is_empty()
                && scene.cell_static_physics_bsp(0x02FE_8008).is_empty(),
            "Dericost Y must not clamp into row 2039"
        );
        assert!(
            scene.cell_static_physics_bsp(0x0203_0013).is_empty(),
            "Dereth cell must remain empty when registering Dericost container"
        );
        assert_eq!(scene.statics_physics_bsp(0x0203_8000).len(), 1);
        assert!(scene.statics_physics_bsp(0x0203_0000).is_empty());

        let floor = scene
            .probe_dynamic_building_surface(origin.x, origin.y, origin.z + 1.0)
            .expect("probe hits Dericost container interior floor");
        assert!((floor.0 - (origin.z + 0.162)).abs() < 1e-3);
        assert!(floor.1.z >= FLOOR_Z);

        let roof = scene
            .probe_dynamic_building_surface(origin.x, origin.y, origin.z + 3.5)
            .expect("probe hits Dericost container roof");
        assert!((roof.0 - (origin.z + 2.591)).abs() < 1e-3);

        let push = scene
            .resolve_dynamic_building_wall_pushout(
                Vector3::new(origin.x - 1.15, origin.y, origin.z + 1.0),
                0.35,
            )
            .expect("wall pushout triggers at Dericost coords");
        assert!(push.x > 0.05);

        let pose = WorldPosition {
            landblock_id: Guid(expected_cell),
            coords: Vector3::new(50.0, 60.0, 10.0),
            rotation: Quaternion::identity(),
        };
        let static_push = scene
            .resolve_static_bsp_pushout(
                &pose,
                &[Vector3::new(origin.x - 1.15, origin.y, origin.z + 1.0)],
                0.35,
                1,
            )
            .expect("resolve_static_bsp_pushout must preserve bit 15 on Dericost");
        assert!(static_push.x > 0.05);
    }

    #[test]
    fn dericost_south_shore_boundary_straddle_negative_local_y_clamps_to_zero() {
        let mut scene = SpatialScene::new();
        let origin = Vector3::new(10.0, DERICOST_Y_OFFSET + 1.0, 0.0);
        // Rear ramp extends to 68929.0 - 2.949 - 0.85 = 68925.201 (< 68928.0).
        scene.upsert_dynamic_building_bsp(0x5500_0002, 0x0000_8000, make_test_container_bsp(origin, true));

        assert!(
            !scene.cell_static_physics_bsp(0x0000_8001).is_empty(),
            "south-shore Dericost ramp straddling < 68928.0 must clamp to cell gy=0 (0x0000_8001)"
        );
        assert!(
            scene.cell_static_physics_bsp(0x00FE_0008).is_empty()
                && scene.cell_static_physics_bsp(0x00FE_8008).is_empty(),
            "must not clamp into row 2039"
        );
    }

    #[test]
    fn is_envcell_id_masks_dericost_continent_bit() {
        assert!(!is_envcell_id(0x0203_8000));
        assert!(!is_envcell_id(0x0203_8001));
        assert!(!is_envcell_id(0x0203_8040));
        assert!(!is_envcell_id(0x0203_80FF));
        assert!(is_envcell_id(0x0203_0100));
        assert!(is_envcell_id(0x0203_8100));
        assert!(is_envcell_id(0x0203_FFFD));
        assert!(!is_envcell_id(0x0203_FFFE));
        assert!(!is_envcell_id(0x0203_FFFF));
    }

    #[test]
    fn straddling_dynamic_bsp_evicted_cleanly_by_clear_static_physics_bsps_and_batched_clear() {
        let mut scene = SpatialScene::new();
        let dericost_guid = 0x5500_0010;
        let dereth_guid = 0x5500_0011;

        // Straddles East boundary between 0x0203_8000 (x < 576) and 0x0303_8000 (x >= 576).
        let dericost_origin = Vector3::new(3.0 * 192.0 - 0.5, DERICOST_Y_OFFSET + 3.0 * 192.0 + 60.0, 10.0);
        let dereth_origin = Vector3::new(2.0 * 192.0 + 50.0, 3.0 * 192.0 + 60.0, 10.0);

        scene.upsert_dynamic_building_bsp(
            dericost_guid,
            0x0203_8000,
            make_test_container_bsp(dericost_origin, false),
        );
        scene.upsert_dynamic_building_bsp(
            dereth_guid,
            0x0203_0000,
            make_test_container_bsp(dereth_origin, false),
        );

        let home_cell = lcoord_to_cellid(23, 26) | 0x8000; // 0x0203_803B
        let neighbor_cell = lcoord_to_cellid(24, 26) | 0x8000; // 0x0303_8003
        let dereth_cell = lcoord_to_cellid(18, 26); // 0x0203_0013

        assert_eq!(scene.dynamic_building_bsp_count(), 2);
        assert!(!scene.cell_static_physics_bsp(home_cell).is_empty());
        assert!(!scene.cell_static_physics_bsp(neighbor_cell).is_empty());
        assert!(!scene.cell_static_physics_bsp(dereth_cell).is_empty());
        assert_eq!(scene.building_bsps.len(), 2);

        // 1. Evict via clear_static_physics_bsps_for_landblock
        let removed = scene.clear_static_physics_bsps_for_landblock(0x0203_8000);
        assert_eq!(removed, 1);
        assert_eq!(scene.dynamic_building_bsp_count(), 1);
        assert!(!scene.statics_physics_bsp.contains_key(&0x0203_8000));
        assert!(!scene.cell_static_physics_bsp.contains_key(&home_cell));
        assert!(
            !scene.cell_static_physics_bsp.contains_key(&neighbor_cell),
            "straddled neighbor cell must be evicted too"
        );
        assert_eq!(scene.building_bsps.len(), 1, "building_bsps pruned");
        assert!(
            scene
                .probe_dynamic_building_surface(dericost_origin.x, dericost_origin.y, 12.0)
                .is_none()
        );
        assert!(
            scene
                .probe_dynamic_building_surface(dereth_origin.x, dereth_origin.y, 12.0)
                .is_some(),
            "opposite continent Dereth container must stay intact"
        );
        assert!(!scene.cell_static_physics_bsp(dereth_cell).is_empty());

        // 2. Re-insert and evict via clear_landblocks_collision (batched path)
        scene.upsert_dynamic_building_bsp(
            dericost_guid,
            0x0203_8000,
            make_test_container_bsp(dericost_origin, false),
        );
        assert_eq!(scene.dynamic_building_bsp_count(), 2);
        assert!(!scene.cell_static_physics_bsp(neighbor_cell).is_empty());

        let (_, _, _, _, bsps_removed) = scene.clear_landblocks_collision(&[0x0203_8000]);
        assert_eq!(bsps_removed, 1);
        assert_eq!(scene.dynamic_building_bsp_count(), 1);
        assert!(!scene.statics_physics_bsp.contains_key(&0x0203_8000));
        assert!(!scene.cell_static_physics_bsp.contains_key(&home_cell));
        assert!(
            !scene.cell_static_physics_bsp.contains_key(&neighbor_cell),
            "batched clear must evict straddled neighbor cells too"
        );
        assert_eq!(scene.building_bsps.len(), 1);
        assert!(
            scene
                .probe_dynamic_building_surface(dericost_origin.x, dericost_origin.y, 12.0)
                .is_none()
        );
        assert!(
            !scene.cell_static_physics_bsp(dereth_cell).is_empty(),
            "batched Dericost unload must not clear Dereth cells"
        );
        assert_eq!(scene.statics_physics_bsp(0x0203_0000).len(), 1);
    }

    #[test]
    fn upsert_move_across_cells_and_landblocks_leaves_no_stale_entries() {
        let mut scene = SpatialScene::new();
        let guid = 0x5500_0020;

        let origin_a = Vector3::new(2.0 * 192.0 + 50.0, DERICOST_Y_OFFSET + 3.0 * 192.0 + 60.0, 10.0);
        let cell_a = 0x0203_8013;
        scene.upsert_dynamic_building_bsp(guid, 0x0203_8000, make_test_container_bsp(origin_a, false));
        assert!(!scene.cell_static_physics_bsp(cell_a).is_empty());

        let origin_b = Vector3::new(4.0 * 192.0 + 50.0, DERICOST_Y_OFFSET + 5.0 * 192.0 + 60.0, 10.0);
        let cell_b = 0x0405_8013;
        scene.upsert_dynamic_building_bsp(guid, 0x0405_8000, make_test_container_bsp(origin_b, false));

        assert_eq!(scene.dynamic_building_bsp_count(), 1);
        assert!(!scene.statics_physics_bsp.contains_key(&0x0203_8000));
        assert!(!scene.cell_static_physics_bsp.contains_key(&cell_a));
        assert_eq!(scene.statics_physics_bsp(0x0405_8000).len(), 1);
        assert!(!scene.cell_static_physics_bsp(cell_b).is_empty());

        assert!(scene.remove_dynamic_building_bsp(guid));
        assert!(scene.statics_physics_bsp.is_empty());
        assert!(scene.cell_static_physics_bsp.is_empty());
        assert!(scene.building_bsps.is_empty());
    }

    #[test]
    fn bake_outdoor_static_overlap_preserves_dericost_bit15_without_clobbering_dereth() {
        let mut scene = SpatialScene::new();
        scene.populate_terrain_heights(0x0203_8000, [10.0; 81]);
        scene.populate_terrain_heights(0x0203_0000, [10.0; 81]);

        // Static BSP on Dericost (0x0203_8000) straddling cells (16,25)->0x800A and (17,25)->0x8012
        // x in [16*24+20 .. 17*24+4], y in [DERICOST_Y_OFFSET + 25*24+5 .. +15] -> cell_x=0..1, cell_y=1 -> 0x02, 0x0A; wait:
        // gx = 2*8 + 1 = 17, gy = 3*8 + 2 = 26 -> lcoord_to_cellid(17, 26) = 0x0203_000B!
        // With boundary at x = 2*192 + 24.0 (between cell_x=0 and cell_x=1) and gy=26 (y = 636 -> cell_y=2 -> 1*8+2+1=0x0B):
        let dericost_origin = Vector3::new(2.0 * 192.0 + 24.0, DERICOST_Y_OFFSET + 3.0 * 192.0 + 60.0, 10.0);
        let dereth_origin = Vector3::new(2.0 * 192.0 + 24.0, 3.0 * 192.0 + 60.0, 10.0);

        scene.insert_static_physics_bsp(0x0203_8000, make_test_container_bsp(dericost_origin, false));
        scene.insert_static_physics_bsp(0x0203_0000, make_test_container_bsp(dereth_origin, false));

        let dereth_regs = scene.bake_outdoor_static_overlap_for_landblock(0x0203_0000, true);
        assert!(dereth_regs > 0);
        let dereth_before = scene.cell_static_physics_bsp(0x0203_000B).len();
        assert!(dereth_before > 0);

        let dericost_regs = scene.bake_outdoor_static_overlap_for_landblock(0x0203_8000, true);
        assert!(dericost_regs > 0, "Dericost outdoor static overlap bake must register > 0 cells");
        assert!(
            !scene.cell_static_physics_bsp(0x0203_800B).is_empty(),
            "Dericost cell 0x0203_800B must receive static overlap entry"
        );
        assert_eq!(
            scene.cell_static_physics_bsp(0x0203_000B).len(),
            dereth_before,
            "Baking Dericost 0x0203_8000 must NOT clobber Dereth 0x0203_000B"
        );

        // Re-baking Dericost must remain idempotent and keep Dereth intact
        let dericost_regs2 = scene.bake_outdoor_static_overlap_for_landblock(0x0203_8000, true);
        assert_eq!(dericost_regs2, dericost_regs);
        assert_eq!(scene.cell_static_physics_bsp(0x0203_800B).len(), 1);
        assert_eq!(scene.cell_static_physics_bsp(0x0203_000B).len(), dereth_before);
    }

    #[test]
    fn clear_cells_for_landblock_removes_dynamic_building_bsps() {
        let mut scene = SpatialScene::new();
        let dericost_origin = Vector3::new(3.0 * 192.0 - 0.5, DERICOST_Y_OFFSET + 3.0 * 192.0 + 60.0, 10.0);
        let dereth_origin = Vector3::new(2.0 * 192.0 + 50.0, 3.0 * 192.0 + 60.0, 10.0);

        scene.upsert_dynamic_building_bsp(0x5500_0030, 0x0203_8000, make_test_container_bsp(dericost_origin, false));
        scene.upsert_dynamic_building_bsp(0x5500_0031, 0x0203_0000, make_test_container_bsp(dereth_origin, false));
        let neighbor_cell = lcoord_to_cellid(24, 26) | 0x8000;
        assert!(!scene.cell_static_physics_bsp(neighbor_cell).is_empty());

        scene.clear_cells_for_landblock(0x0203_8000);
        assert_eq!(scene.dynamic_building_bsp_count(), 1);
        assert!(scene.probe_dynamic_building_surface(dericost_origin.x, dericost_origin.y, 12.0).is_none());
        assert!(scene.cell_static_physics_bsp(neighbor_cell).is_empty());
        assert!(scene.statics_physics_bsp(0x0203_8000).is_empty());
        assert!(scene.probe_dynamic_building_surface(dereth_origin.x, dereth_origin.y, 12.0).is_some());
    }

    #[test]
    fn clear_landblocks_collision_preserves_dereth_collision_parts_when_evicting_dericost() {
        let mut scene = SpatialScene::new();
        scene.populate_terrain_heights(0x0203_0000, [10.0; 81]);
        scene.populate_terrain_heights(0x0203_8000, [20.0; 81]);
        scene.mark_landblock_collision_part(0x0203_0000, 0x03);
        scene.mark_landblock_collision_part(0x0203_8000, 0x03);

        assert!(scene.landblock_collision_ready(0x0203_0001));
        assert!(scene.landblock_collision_ready(0x0203_8001));

        scene.clear_landblocks_collision(&[0x0203_8000]);

        assert!(
            scene.landblock_collision_ready(0x0203_0001),
            "Evicting Dericost 0x0203_8000 must preserve Dereth 0x0203_0000 landblock_collision_parts"
        );
        assert!(
            !scene.landblock_collision_ready(0x0203_8001),
            "Evicting Dericost 0x0203_8000 must clear Dericost 0x0203_8000 landblock_collision_parts"
        );
    }
}
