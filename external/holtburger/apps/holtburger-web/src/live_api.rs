//! Snapshot the same WorldState used by the player panels. JSON keeps nested
//! stat explanations together across the WASM bridge without boxed JS handles.
use super::SessionHandle;
use holtburger_common::Guid;
use holtburger_common::properties::{PropertyInt64, PropertyString};
use holtburger_world::crafting::salvage::{SalvageEvaluation, find_salvage_tool};
use serde_json::json;

pub(super) fn salvage_view(evaluation: SalvageEvaluation) -> serde_json::Value {
    match evaluation {
        SalvageEvaluation::Ready { review, bags } => json!({
            "kind": "ready", "tool": review.tool.guid.0,
            "bags": bags.iter().map(|b| json!({
                "materialType": b.material_type.to_string(), "units": b.units, "workmanship": b.workmanship
            })).collect::<Vec<_>>(),
        }),
        SalvageEvaluation::PendingDetails { tool, items } => json!({
            "kind": "pending-details", "tool": tool.guid.0,
            "items": items.iter().map(|g| g.0).collect::<Vec<_>>(),
        }),
        SalvageEvaluation::Rejected { reason } => json!({"kind":"rejected","reason":reason}),
    }
}
use wasm_bindgen::prelude::*;

#[derive(Default)]
pub(crate) struct CharacterRoster {
    pub(crate) characters: Vec<super::CharacterSummary>,
    pub(crate) max_slots: u32,
}

#[wasm_bindgen]
impl SessionHandle {
    #[wasm_bindgen(js_name = maxCharacterSlots)]
    pub fn max_character_slots(&self) -> u32 {
        self.character_list.borrow().max_slots
    }

    /// The scene stores global vertices. The API uses the owning landblock's
    /// coordinate frame for both indoor positions and doorway polygons.
    #[wasm_bindgen(js_name = liveCellGeometry)]
    pub fn live_cell_geometry(&self, landblock: u32) -> Option<String> {
        use holtburger_common::Vector3;
        let guard = self.world.try_borrow().ok()?;
        let scene = &guard.as_ref()?.scene;
        let high = landblock & 0xffff0000;
        let offset = Vector3::new(
            (high >> 24) as f32 * 192.0,
            ((high >> 16) & 255) as f32 * 192.0,
            0.0,
        );
        let mut cells = Vec::new();
        for (id, bounds) in scene
            .cell_aabbs_iter()
            .filter(|(id, _)| id & 0xffff0000 == high)
        {
            let origin = scene
                .cell_membership(id)
                .map(|m| m.origin)
                .unwrap_or_else(|| (bounds.min + bounds.max) * 0.5);
            let floors = scene
                .cell_triangles(id)
                .iter()
                .filter_map(|t| {
                    let n = (t.v1 - t.v0).cross(&(t.v2 - t.v0)).normalize();
                    (n.z >= 0.7).then_some([t.v0 - offset, t.v1 - offset, t.v2 - offset])
                })
                .collect::<Vec<_>>();
            let portals = scene.cell_portal_polygons_for(id).iter().filter(|p| p.vertices.len() >= 3)
                .map(|p| json!({"other": p.other_cell_id, "vertices": p.vertices.iter().map(|v| *v-offset).collect::<Vec<_>>() }))
                .collect::<Vec<_>>();
            cells.push(json!({
                "cellId": id, "origin": origin-offset, "seenOutside": scene.cell_seen_outside(id),
                "visibleCells": scene.cell_visibility_neighbours(id), "portals": portals, "floors": floors,
            }));
        }
        if cells.is_empty() && scene.terrain_cell_heights(high | 1).is_none() {
            return None;
        }
        serde_json::to_string(&cells).ok()
    }

    #[wasm_bindgen(js_name = liveJumpProfile)]
    pub fn live_jump_profile(&self) -> Option<Vec<f32>> {
        use holtburger_common::stats::{SkillType, VitalType};
        use holtburger_world::context::WorldContextExt;
        use holtburger_world::player::PlayerState;
        let guard = self.world.try_borrow().ok()?;
        let w = guard.as_ref()?;
        let stamina = w.player.vitals.get(&VitalType::Stamina)?.current;
        let skill = PlayerState::exhausted_jump_skill(
            w.player.skills.get(&SkillType::Jump)?.current,
            stamina,
        );
        let burden = w.player_burden()?;
        let speed = w
            .resolve_self_movement_capabilities()
            .ok()?
            .resolved_manual_run_speed();
        let vz = PlayerState::compute_jump_velocity_z(1.0, burden, skill);
        Some(vec![speed, vz, burden])
    }

    #[wasm_bindgen(js_name = recallDestination)]
    pub fn recall_destination(&self, destination: &str) -> Result<(), JsValue> {
        use super::SessionCommand;
        let command = match destination {
            "marketplace" => SessionCommand::TeleToMarketPlace,
            "house" => SessionCommand::TeleToHouse,
            "allegiance-housing" => SessionCommand::TeleToMansion,
            _ => return Err(JsValue::from_str("Unknown recall destination")),
        };
        self.cmd_tx
            .unbounded_send(command)
            .map_err(|_| JsValue::from_str("Session closed"))
    }

    #[wasm_bindgen(js_name = liveJumpTo)]
    pub fn live_jump_to(&self, power: f32, x: f32, y: f32, z: f32) -> Result<(), JsValue> {
        if !power.is_finite()
            || !(0.0..=1.0).contains(&power)
            || ![x, y, z].into_iter().all(f32::is_finite)
        {
            return Err(JsValue::from_str("Invalid jump"));
        }
        self.cmd_tx
            .unbounded_send(super::SessionCommand::Jump {
                power,
                target: Some(holtburger_common::Vector3::new(x, y, z)),
            })
            .map_err(|_| JsValue::from_str("Session closed"))
    }

    #[wasm_bindgen(js_name = liveInstanceSequence)]
    pub fn live_instance_sequence(&self, guid: u32) -> Option<u16> {
        let guard = self.world.try_borrow().ok()?;
        Some(
            guard
                .as_ref()?
                .get_visible_entity(Guid(guid))?
                .instance_sequence(),
        )
    }

    #[wasm_bindgen(js_name = liveSalvage)]
    pub async fn live_salvage(
        &self,
        tool: Option<u32>,
        items: Vec<u32>,
        submit: bool,
        manual: Option<bool>,
    ) -> Result<String, JsValue> {
        let eval = {
            let guard = self
                .world
                .try_borrow()
                .map_err(|_| JsValue::from_str("World busy"))?;
            let world = guard
                .as_ref()
                .ok_or_else(|| JsValue::from_str("Not in world"))?;
            if let Some(tool) = find_salvage_tool(world, tool.map(Guid)) {
                world.evaluate_salvage(tool, &items.into_iter().map(Guid).collect::<Vec<_>>())
            } else {
                SalvageEvaluation::Rejected {
                    reason: "Carried Ust required".into(),
                }
            }
        };
        if manual.unwrap_or(false) {
            let approved = self.salvage_review.take();
            if let SalvageEvaluation::Ready { review, .. } = &eval {
                if submit && approved.as_ref() != Some(review) {
                    return Ok(
                        json!({"kind":"changed","evaluation":salvage_view(eval)}).to_string()
                    );
                }
                if !submit {
                    self.salvage_review.replace(Some(review.clone()));
                }
            }
        }
        if !submit {
            return Ok(salvage_view(eval).to_string());
        }
        let SalvageEvaluation::Ready { review, .. } = eval else {
            return Ok(match eval {
                SalvageEvaluation::Rejected { .. } => salvage_view(eval),
                _ => json!({"kind":"changed","evaluation":salvage_view(eval)}),
            }
            .to_string());
        };
        let (result, ack) = futures::channel::oneshot::channel();
        self.cmd_tx
            .unbounded_send(super::SessionCommand::ReviewedSalvage {
                review: Box::new(review),
                result,
            })
            .map_err(|_| JsValue::from_str("Session closed"))?;
        ack.await
            .map_err(|_| JsValue::from_str("Salvage interrupted"))
    }

    #[wasm_bindgen(js_name = tellNpc)]
    pub fn tell_npc(&self, target: u32, message: String) -> Result<(), JsValue> {
        if target == 0 || message.trim().is_empty() {
            return Err(JsValue::from_str("NPC and message required"));
        }
        self.cmd_tx
            .unbounded_send(super::SessionCommand::TellNpc { target, message })
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen(js_name = corpseConsent)]
    pub fn corpse_consent(&self, player_name: String, grant: bool) -> Result<(), JsValue> {
        if player_name.trim().is_empty() {
            return Err(JsValue::from_str("Player name required"));
        }
        self.cmd_tx
            .unbounded_send(super::SessionCommand::CorpseConsent { player_name, grant })
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    #[wasm_bindgen(js_name = titleName)]
    pub fn title_name(&self, id: u32) -> Option<String> {
        holtburger_content::CharacterTitleCatalog::english()
            .title(id)
            .map(str::to_owned)
    }

    #[wasm_bindgen(js_name = lockpickBonus)]
    pub fn lockpick_bonus(&self, wcid: u32) -> Option<i32> {
        holtburger_content::lockpick_bonus(wcid)
    }

    /// Inspect the current entity (or stock item) using the same public and
    /// appraised state as the terminal. Preserve property keys verbatim.
    #[wasm_bindgen(js_name = liveInspection)]
    pub fn live_inspection(&self, guid: u32, properties: bool) -> Option<String> {
        use holtburger_common::properties::{DamageType, ItemType, WorldObjectExt as _};
        use holtburger_common::stats::SkillType;
        use holtburger_world::inspection::{InspectionContext, InspectionSource, ObjectInspection};
        let guard = self.world.try_borrow().ok()?;
        let world = guard.as_ref()?;
        let source = world
            .get_visible_entity(Guid(guid))
            .map(InspectionSource::from_entity)
            .or_else(|| {
                world
                    .vendor
                    .as_ref()?
                    .items
                    .iter()
                    .find(|item| item.guid == Guid(guid))
                    .map(InspectionSource::from_vendor_item)
            })?;
        let context = InspectionContext::new(holtburger_content::CharacterTitleCatalog::english());
        let name = |n: &str| n.to_ascii_lowercase().replace('_', "-");
        let damage = |bits| {
            DamageType::from_bits_truncate(bits)
                .iter_names()
                .map(|(n, _)| name(n))
                .collect::<Vec<_>>()
        };
        let mut result = json!({
            "spellBook":source.spell_book, "armorProfile":source.armor_profile,
            "creatureProfile":source.creature_profile,
            "name":source.name(), "wcid":source.wcid
        });
        if properties {
            result["properties"] = json!(source.properties);
        }
        if let Some(w) = source.weapon_profile {
            result["weaponProfile"] = json!({
                "damage":w.damage, "damageMod":w.damage_mod, "damageType":w.damage_type,
                "damageTypes":damage(w.damage_type), "damageVariance":w.damage_variance,
                "weaponLength":w.weapon_length, "weaponOffense":w.weapon_offense,
                "weaponTime":w.weapon_time, "weaponSkill":w.weapon_skill,
                "weaponSkillName":SkillType::from_repr(w.weapon_skill).map(|s| format!("{s:?}")),
                "maxVelocity":w.max_velocity, "maxVelocityEstimated":w.max_velocity_estimated
            });
        }
        match ObjectInspection::from_object(&source, context) {
            Ok(inspection) => {
                let mut view = serde_json::to_value(&inspection).ok()?;
                let mut details = view["details"].take();
                view["kind"] = details["kind"].take();
                if let holtburger_world::inspection::ObjectInspectionDetails::Item(item) =
                    &inspection.details
                {
                    if let Some(weapon) = &item.weapon {
                        details["details"]["weapon"]["damageTypes"] =
                            json!(damage(weapon.damage_type.bits()));
                    }
                    details["details"]["artwork"]["itemTypes"] = json!(
                        ItemType::from_bits_truncate(item.artwork.item_type)
                            .iter_names()
                            .map(|(n, _)| name(n))
                            .collect::<Vec<_>>()
                    );
                }
                view["details"] = details["details"].take();
                result["inspection"] = view;
            }
            Err(error) => result["reason"] = json!(error.to_string()),
        }
        Some(result.to_string())
    }

    #[wasm_bindgen(js_name = liveCharacterSheet)]
    pub fn live_character_sheet(&self) -> Option<String> {
        let guard = self.world.try_borrow().ok()?;
        let world = guard.as_ref()?;
        let player = &world.player;
        let calc = world.sheet_calculations();
        let level = world.get_level_info();
        let attributes = player
            .attribute_snapshot()
            .into_iter()
            .map(|a| {
                json!({
                    "attrType": a.attr_type, "base": a.base, "current": a.current, "ranks": a.ranks,
                    "nextRankXp": a.next_rank_xp, "spentXp": a.spent_xp, "start": a.start,
                    "breakdown": calc.evaluate_attribute(a.attr_type, a.base)
                })
            })
            .collect::<Vec<_>>();
        let vitals = player.vital_snapshot().into_iter().map(|v| json!({
            "vitalType": v.vital_type, "base": v.base, "current": v.current, "ranks": v.ranks,
            "nextRankXp": v.next_rank_xp, "spentXp": v.spent_xp, "start": v.start,
            "buffedMax": v.buffed_max, "breakdown": calc.evaluate_vital(&v)
        })).collect::<Vec<_>>();
        let skills = player.skill_snapshot().into_iter().map(|s| json!({
            "availableInEor": s.skill_type.is_eor(),
            "description": world.skill_table.skill_base_hash.get(&(s.skill_type as u32)).map(|v| &v.description),
            "stat": {
                "skillType": s.skill_type, "base": s.base, "current": s.current, "ranks": s.ranks,
                "nextRankXp": s.next_rank_xp, "spentXp": s.spent_xp, "init": s.init,
                "trainedCost": s.trained_cost, "specializedCost": s.specialized_cost,
                "training": s.training, "breakdown": calc.evaluate_skill(&s)
            }
        })).collect::<Vec<_>>();
        Some(json!({
            "character": player.guid.0, "name": world.player_string_property(PropertyString::Name),
            "level": {
                "level": level.level, "currentXp": level.current_xp.to_string(),
                "unspentXp": level.unspent_xp.to_string(), "unspentSkillPoints": level.unspent_skill_points,
                "availableLuminance": level.available_luminance.to_string(), "nextLevelXp": level.next_level_xp.to_string(),
                "xpIntoLevel": level.xp_into_level.to_string(), "xpForNextLevel": level.xp_for_next_level.to_string()
            },
            "maximumLuminance": world.player_int64_property(PropertyInt64::MaximumLuminance).map(|v| v.to_string()),
            "armor": world.player_armor(), "resistances": world.player_resistances(),
            "vitae": world.player_vitae(), "info": world.character_info(),
            "attributes": attributes, "vitals": vitals, "skills": skills, "guardedTargets": []
        }).to_string())
    }

    #[wasm_bindgen(js_name = liveEnchantments)]
    pub fn live_enchantments(&self) -> Option<String> {
        let guard = self.world.try_borrow().ok()?;
        serde_json::to_string(&guard.as_ref()?.player_effects()).ok()
    }

    /// Compare server observations without including the ticking UI countdown.
    #[wasm_bindgen(js_name = liveEffectSignature)]
    pub fn live_effect_signature(&self) -> Option<String> {
        let guard = self.world.try_borrow().ok()?;
        let player = &guard.as_ref()?.player;
        let starts: Vec<_> = player
            .enchantments
            .iter()
            .map(|e| player.enchantment_abs_start.get(&(e.spell_id, e.layer)))
            .collect();
        serde_json::to_string(&(&player.enchantments, starts)).ok()
    }
}
