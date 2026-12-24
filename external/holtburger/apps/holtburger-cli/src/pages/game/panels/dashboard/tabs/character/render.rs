use holtburger_dat::file_type::skill_table::{SkillFormula, SkillTable};
use holtburger_world::enchantments::{
    AffectedStat, EnchantmentKind, EnchantmentOperation, ResistanceStat, ResolvedEnchantment,
};
use holtburger_world::stats::{AttributeType, SkillType, TrainingLevel};
use ratatui::Frame;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{List, ListItem, Paragraph};
use std::collections::{BTreeMap, HashMap};

use super::tab::CharacterTab;
use crate::pages::game::{GameData, ViewState};
use crate::theme;
use crate::types::StatType;
use crate::utils::{format_character_age, format_cost};

/// A single row owns both its displayed cost and its command. Never derive a
/// spend from a formatted price or from partial stat updates.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Purchase {
    Ready(holtburger_core::client::progression::ClientProgressionQuote),
    ShortXp(u32),
    ShortCredits(u32),
    Pending,
    Capped,
    None,
}

impl Purchase {
    fn for_row(
        data: &GameData,
        target: StatType,
        ranks: u32,
        spent_xp: u32,
        training: Option<TrainingLevel>,
    ) -> Self {
        use holtburger_core::client::progression::ClientProgressionUnavailable as Reason;
        use holtburger_world::progression::{
            ProgressionTargetState, ProgressionUnavailable as World,
        };
        let Some(row) = data.progression.get(&target) else {
            return Self::None;
        };
        match row.result {
            Ok(submitted) => {
                let q = submitted.quote;
                let Some(info) = &data.level_info else {
                    return Self::None;
                };
                let current = ProgressionTargetState {
                    ranks,
                    spent_xp,
                    training,
                };
                if Some(q.character) == data.player_guid
                    && q.intent.target() == target
                    && q.target_state == current
                    && q.available_xp == info.unspent_xp
                    && q.available_credits == info.unspent_skill_points
                {
                    Self::Ready(submitted)
                } else {
                    Self::None
                }
            }
            Err(Reason::AwaitingTargetUpdate) => Self::Pending,
            Err(Reason::World(World::InsufficientXp { required, .. })) => Self::ShortXp(required),
            Err(Reason::World(World::InsufficientCredits { required, .. })) => {
                Self::ShortCredits(required)
            }
            Err(Reason::World(World::RankCap)) => Self::Capped,
            _ => Self::None,
        }
    }

    fn label(self) -> Option<(String, Color)> {
        match self {
            Self::Ready(q)
                if matches!(
                    q.quote.intent,
                    holtburger_world::progression::ProgressionIntent::Train { .. }
                ) =>
            {
                Some((format!("{} SP", q.quote.credits_spent), Color::Green))
            }
            Self::Ready(q) => Some((format!("{} XP", q.quote.xp_spent), Color::Green)),
            Self::ShortXp(xp) => Some((format!("{} XP", xp), Color::Yellow)),
            Self::ShortCredits(cost) => Some((format!("{cost} SP"), Color::Yellow)),
            Self::Pending => Some(("Awaiting server".into(), Color::Cyan)),
            Self::Capped => Some(("Max".into(), Color::DarkGray)),
            Self::None => None,
        }
    }
}

pub enum CharTabLine {
    Header(&'static str),
    Stat {
        label: String,
        value: String,
        formula: Option<String>,
        purchase: Purchase,
        stat_type: Option<StatType>,
        training: Option<TrainingLevel>,
    },
    Enchantment(DisplayedEnchantment),
    Miscellaneous(DisplayedEnchantment),
    Spacer,
}

#[derive(Clone)]
pub struct DisplayedEnchantment {
    instance: ResolvedEnchantment,
    operation: EnchantmentOperation,
    remaining_seconds: Option<f64>,
    overridden: bool,
}

impl DisplayedEnchantment {
    pub(super) fn key(&self) -> holtburger_world::enchantments::EnchantmentKey {
        self.instance.key
    }
}

/// Shared stat label and its TUI rows, including overridden contributions.
struct StatEnchantments {
    name: String,
    rows: Vec<DisplayedEnchantment>,
}

pub fn render_character_tab(
    tab: &mut CharacterTab,
    f: &mut Frame,
    data: &GameData,
    _view: &ViewState,
    area: Rect,
) {
    let mut bottom_area = area;

    if let Some(info) = &data.level_info {
        let summary_chunks = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Length(1), Constraint::Min(0)])
            .split(area);

        let top_area = summary_chunks[0];
        bottom_area = summary_chunks[1];

        let text = get_character_summary_text(info);

        let summary = Paragraph::new(Line::from(vec![Span::styled(
            text,
            Style::default().fg(theme::SUMMARY_FG),
        )]));
        f.render_widget(summary, top_area);
    }

    let selected_index = tab.selected_index;
    let lines = get_char_tab_lines(data);
    tab.shown = match lines.get(selected_index) {
        Some(CharTabLine::Stat {
            purchase: Purchase::Ready(quote),
            ..
        }) if bottom_area.height > 0 && bottom_area.width > 0 => Some((selected_index, *quote)),
        _ => None,
    };
    let items = get_stats_list_items(selected_index, data, &lines);
    let content_len = items.len();

    let dashboard_list = List::new(items)
        .highlight_style(theme::selection_style())
        .highlight_symbol(theme::SELECTION_SYMBOL);

    let list_state = &mut tab.list_state;
    list_state.select(Some(selected_index));

    f.render_stateful_widget(dashboard_list, bottom_area, list_state);
    let offset = list_state.offset();
    crate::components::scroll::render_scrollbar(f, bottom_area, content_len, offset);

    let _height = bottom_area.height as usize;
}

fn get_character_summary_text(info: &holtburger_world::stats::CharacterLevelInfo) -> String {
    let mut parts = Vec::new();

    if info.xp_for_next_level > 0 {
        parts.push(format!(
            "{} XP to {}",
            format_cost(info.xp_for_next_level.saturating_sub(info.xp_into_level)),
            info.level + 1
        ));
    }

    parts.push(format!("{} XP unspent", format_cost(info.unspent_xp)));

    if info.available_luminance > 0 {
        parts.push(format!("{} Lum", format_cost(info.available_luminance)));
    }

    parts.push(format!("{} SP", info.unspent_skill_points));

    parts.join(" | ")
}

fn get_stats_list_items(
    selected_index: usize,
    data: &GameData,
    items: &[CharTabLine],
) -> Vec<ListItem<'static>> {
    let mut list_items = Vec::new();

    let header_style = Style::default()
        .fg(Color::Black)
        .bg(Color::Cyan)
        .add_modifier(Modifier::BOLD);

    for (i, line) in items.iter().enumerate() {
        let highlight = i == selected_index
            && matches!(
                line,
                CharTabLine::Enchantment(_)
                    | CharTabLine::Miscellaneous(_)
                    | CharTabLine::Stat {
                        stat_type: Some(_),
                        ..
                    }
            );

        let style = theme::list_item_style(highlight);

        match line {
            CharTabLine::Header(title) => {
                list_items.push(ListItem::new(Line::from(vec![Span::styled(
                    format!(" {} ", title),
                    header_style,
                )])));
            }
            CharTabLine::Stat {
                label,
                value,
                formula,
                purchase,
                stat_type: _,
                training,
            } => {
                let is_untrained = matches!(
                    training,
                    Some(TrainingLevel::Untrained) | Some(TrainingLevel::Unusable)
                );
                let label = if matches!(training, Some(TrainingLevel::Specialized)) {
                    format!("{} [S]", label)
                } else {
                    label.clone()
                };

                let label_style = if highlight {
                    Style::default().fg(Color::White)
                } else if is_untrained {
                    Style::default().fg(Color::DarkGray)
                } else {
                    Style::default()
                };

                let mut spans = vec![
                    Span::styled(format!("  {:<15} ", label), label_style),
                    Span::styled(
                        value.clone(),
                        if highlight {
                            Style::default().fg(theme::SUMMARY_FG)
                        } else if is_untrained {
                            Style::default().fg(Color::DarkGray)
                        } else {
                            Style::default()
                        },
                    ),
                ];

                if let Some((cost, color)) = purchase.label() {
                    spans.push(Span::styled(
                        format!(" ({cost})"),
                        Style::default().fg(color),
                    ));
                }

                if let Some(formula) = formula {
                    spans.push(Span::raw("  "));
                    spans.push(Span::styled(
                        formula.clone(),
                        Style::default()
                            .fg(if highlight {
                                Color::White
                            } else {
                                Color::DarkGray
                            })
                            .add_modifier(Modifier::ITALIC),
                    ));
                }

                list_items.push(ListItem::new(Line::from(spans)).style(style));
            }
            CharTabLine::Enchantment(enchant) => {
                let color = if enchant.instance.kind == EnchantmentKind::Beneficial {
                    Color::Green
                } else {
                    Color::Red
                };
                let highlight_fg = if highlight {
                    Color::White
                } else {
                    Color::DarkGray
                };
                let val_color = if highlight { Color::Cyan } else { color };
                let time_str = format_duration(enchant.remaining_seconds);

                let spell_name = data.spell_name_or_fallback(enchant.instance.key.spell_id as u32);

                let val_str = if enchant.operation == EnchantmentOperation::Multiplicative {
                    format!("x{:.2}", enchant.instance.stat_mod_value)
                } else {
                    format!("{:+.2}", enchant.instance.stat_mod_value)
                };

                list_items.push(
                    ListItem::new(Line::from(vec![
                        Span::raw(if enchant.overridden {
                            "      ↳ "
                        } else {
                            "    "
                        }),
                        Span::styled(
                            format!("{} ", spell_name),
                            Style::default()
                                .fg(highlight_fg)
                                .add_modifier(Modifier::ITALIC),
                        ),
                        Span::styled(val_str, Style::default().fg(val_color)),
                        Span::styled(
                            format!(" [{}]", time_str),
                            Style::default().fg(highlight_fg),
                        ),
                    ]))
                    .style(style),
                );
            }
            CharTabLine::Miscellaneous(enchant) => {
                let highlight_fg = if highlight {
                    Color::White
                } else {
                    Color::DarkGray
                };
                let name = data.spell_name_or_fallback(enchant.instance.key.spell_id as u32);
                let time_str = format_duration(enchant.remaining_seconds);

                let val_str = if enchant.operation == EnchantmentOperation::Multiplicative {
                    format!("x{:.2}", enchant.instance.stat_mod_value)
                } else {
                    format!("{:+.2}", enchant.instance.stat_mod_value)
                };

                list_items.push(
                    ListItem::new(Line::from(vec![
                        Span::raw(if enchant.overridden { "    ↳ " } else { "  " }),
                        Span::styled(format!("{:<15} ", name), Style::default().fg(Color::Yellow)),
                        Span::styled(val_str, Style::default().fg(Color::Cyan)),
                        Span::styled(
                            format!(" [{}]", time_str),
                            Style::default().fg(highlight_fg),
                        ),
                    ]))
                    .style(style),
                );
            }
            CharTabLine::Spacer => {
                list_items.push(ListItem::new(Line::from("")));
            }
        }
    }

    list_items
}

pub fn get_char_tab_lines(data: &GameData) -> Vec<CharTabLine> {
    let mut lines = Vec::new();

    let mut grouped: BTreeMap<AffectedStat, StatEnchantments> = BTreeMap::new();
    let mut vitae_enchants = Vec::new();

    if !data.player_enchantments.is_empty() {
        let resolved = data.resolved_effects();
        let instances: HashMap<_, _> = resolved
            .instances
            .iter()
            .map(|instance| (instance.key, instance))
            .collect();
        let display =
            |instance: &ResolvedEnchantment, operation, overridden| DisplayedEnchantment {
                instance: instance.clone(),
                operation,
                remaining_seconds: instance.remaining_seconds,
                overridden,
            };
        for instance in &resolved.instances {
            if instance.kind == EnchantmentKind::Vitae {
                vitae_enchants.push(display(
                    instance,
                    EnchantmentOperation::Multiplicative,
                    false,
                ));
            }
        }
        for group in &resolved.groups {
            let section = grouped
                .entry(group.affected_stat)
                .or_insert_with(|| StatEnchantments {
                    name: group.stat_label.clone(),
                    rows: Vec::new(),
                });
            let effective = instances
                .get(&group.effective)
                .expect("resolved group references a missing effective enchantment");
            section
                .rows
                .push(display(effective, group.operation, false));
            for key in &group.overridden {
                let overridden = instances
                    .get(key)
                    .expect("resolved group references a missing overridden enchantment");
                section
                    .rows
                    .push(display(overridden, group.operation, true));
            }
        }
    }
    // 1. Vitals
    lines.push(CharTabLine::Header("VITALS"));

    if data.vitae < 0.999 || !vitae_enchants.is_empty() {
        let penalty_pct = (1.0 - data.vitae) * 100.0;
        lines.push(CharTabLine::Stat {
            label: "Vitae Penalty".to_string(),
            value: format!("{:.0}%", penalty_pct),
            formula: None,
            purchase: Purchase::None,
            stat_type: None,
            training: None,
        });
        for e in vitae_enchants {
            lines.push(CharTabLine::Enchantment(e));
        }
    }

    let mut vitals: Vec<_> = data.vitals.values().collect();
    vitals.sort_by_key(|a| a.vital_type.to_string());
    for v in vitals {
        let val = format!("{} / {}", v.current, v.buffed_max);
        let target = StatType::Vital(v.vital_type);
        let purchase = Purchase::for_row(data, target, v.ranks, v.spent_xp, None);
        lines.push(CharTabLine::Stat {
            label: v.vital_type.to_string(),
            value: val,
            formula: None,
            purchase,
            stat_type: Some(target),
            training: None,
        });
        append_stat_enchantments(
            &mut lines,
            &mut grouped,
            AffectedStat::Vital(v.vital_type as u32),
        );
    }
    lines.push(CharTabLine::Spacer);

    // 2. Attributes
    lines.push(CharTabLine::Header("ATTRIBUTES"));
    let mut attrs: Vec<_> = data.attributes.values().collect();
    attrs.sort_by_key(|a| a.attr_type.to_string());
    for a in attrs {
        let val = if a.current != a.base {
            format!("{} ({})", a.base, a.current)
        } else {
            a.base.to_string()
        };
        let target = StatType::Attribute(a.attr_type);
        let purchase = Purchase::for_row(data, target, a.ranks, a.spent_xp, None);
        lines.push(CharTabLine::Stat {
            label: a.attr_type.to_string(),
            value: val,
            formula: None,
            purchase,
            stat_type: Some(target),
            training: None,
        });
        append_stat_enchantments(
            &mut lines,
            &mut grouped,
            AffectedStat::Attribute(a.attr_type as u32),
        );
    }
    lines.push(CharTabLine::Spacer);

    // 3. Skills
    lines.push(CharTabLine::Header("SKILLS"));
    let mut skills: Vec<_> = data
        .skills
        .values()
        .filter(|s| s.skill_type.is_eor())
        .collect();
    let skill_table = data.skill_table();

    // Sort: (Specialized | Trained) > Untrained, then alphabetically within those two groups
    skills.sort_by(|a, b| {
        let a_is_trained = matches!(
            a.training,
            TrainingLevel::Trained | TrainingLevel::Specialized
        );
        let b_is_trained = matches!(
            b.training,
            TrainingLevel::Trained | TrainingLevel::Specialized
        );

        b_is_trained
            .cmp(&a_is_trained)
            .then_with(|| a.skill_type.to_string().cmp(&b.skill_type.to_string()))
    });

    for s in skills {
        let val = if s.current != s.base {
            format!("{} ({})", s.base, s.current)
        } else {
            s.current.to_string()
        };

        let target = StatType::Skill(s.skill_type);
        let purchase = Purchase::for_row(data, target, s.ranks, s.spent_xp, Some(s.training));
        lines.push(CharTabLine::Stat {
            label: s.skill_type.to_string(),
            value: val,
            formula: skill_formula_text(skill_table.as_deref(), s.skill_type),
            purchase,
            stat_type: Some(target),
            training: Some(s.training),
        });
        append_stat_enchantments(
            &mut lines,
            &mut grouped,
            AffectedStat::Skill(s.skill_type as u32),
        );
    }
    lines.push(CharTabLine::Spacer);

    // 4. Innate Defenses
    lines.push(CharTabLine::Header("INNATE DEFENSES"));
    if data.level_info.is_some() {
        // Innate Armor always first in Innate Defenses
        lines.push(CharTabLine::Stat {
            label: "Innate Armor".to_string(),
            value: data.armor.to_string(),
            formula: None,
            purchase: Purchase::None,
            stat_type: None,
            training: None,
        });
        append_stat_enchantments(&mut lines, &mut grouped, AffectedStat::Armor);

        let mut resists = vec![
            (ResistanceStat::Slash, data.resistances.slash),
            (ResistanceStat::Pierce, data.resistances.pierce),
            (ResistanceStat::Bludgeon, data.resistances.bludgeon),
            (ResistanceStat::Fire, data.resistances.fire),
            (ResistanceStat::Cold, data.resistances.cold),
            (ResistanceStat::Acid, data.resistances.acid),
            (ResistanceStat::Electric, data.resistances.electric),
            (ResistanceStat::Nether, data.resistances.nether),
        ];
        resists.sort_by_key(|a| a.0.float_property().to_string());

        for (resistance, val) in resists {
            lines.push(CharTabLine::Stat {
                label: format!("{:?}", resistance.float_property()),
                value: format!("{:.2}", val),
                formula: None,
                purchase: Purchase::None,
                stat_type: None,
                training: None,
            });
            append_stat_enchantments(
                &mut lines,
                &mut grouped,
                AffectedStat::Resistance(resistance),
            );
        }
    }

    lines.push(CharTabLine::Spacer);

    // 5. Misc
    if !grouped.is_empty() {
        lines.push(CharTabLine::Header("MISC"));
        for (_affected_stat, section) in grouped {
            lines.push(CharTabLine::Stat {
                label: section.name,
                value: String::new(),
                formula: None,
                purchase: Purchase::None,
                stat_type: None,
                training: None,
            });
            for enchant in section.rows {
                lines.push(CharTabLine::Miscellaneous(enchant));
            }
        }
        lines.push(CharTabLine::Spacer);
    }

    // 6. Character Info (Masteries, Augmentations, Milestones, Fake Skills, Endurance)
    if let Some(info) = &data.character_info {
        append_character_info_sections(&mut lines, data, info);
    }

    lines
}

fn push_info_row(lines: &mut Vec<CharTabLine>, label: impl Into<String>, value: impl Into<String>) {
    lines.push(CharTabLine::Stat {
        label: label.into(),
        value: value.into(),
        formula: None,
        purchase: Purchase::None,
        stat_type: None,
        training: None,
    });
}

fn append_character_info_sections(
    lines: &mut Vec<CharTabLine>,
    data: &GameData,
    info: &holtburger_world::player::character_info::CharacterInfo,
) {
    lines.push(CharTabLine::Header("ENDURANCE"));
    push_info_row(
        lines,
        "Natural Resistance",
        info.endurance.resistance.label(),
    );
    push_info_row(
        lines,
        "Natural Regeneration",
        info.endurance.regeneration.label(),
    );
    lines.push(CharTabLine::Spacer);

    lines.push(CharTabLine::Header("MASTERIES"));
    push_info_row(
        lines,
        "Melee",
        info.masteries
            .melee
            .map(|m| m.label().into_owned())
            .unwrap_or_else(|| "None".to_string()),
    );
    push_info_row(
        lines,
        "Ranged",
        info.masteries
            .ranged
            .map(|m| m.label().into_owned())
            .unwrap_or_else(|| "None".to_string()),
    );
    push_info_row(
        lines,
        "Summoning",
        info.masteries
            .summoning
            .map(|m| m.label().into_owned())
            .unwrap_or_else(|| "None".to_string()),
    );
    lines.push(CharTabLine::Spacer);

    if !info.luminance_augmentations.is_empty() {
        lines.push(CharTabLine::Header("LUMINANCE AUGS"));
        for entry in &info.luminance_augmentations {
            push_info_row(lines, entry.kind.label(), format!("x{}", entry.count));
        }
        lines.push(CharTabLine::Spacer);
    }

    if !info.augmentations.is_empty() {
        lines.push(CharTabLine::Header("AUGMENTATIONS"));
        for entry in &info.augmentations {
            push_info_row(lines, entry.kind.label(), format!("x{}", entry.count));
        }
        lines.push(CharTabLine::Spacer);
    }

    lines.push(CharTabLine::Header("CHARACTER DETAILS"));
    if let Some(ts) = info.creation_timestamp {
        push_info_row(lines, "Created", format_unix_utc(ts));
    }
    if let Some(age) = info.age_seconds {
        push_info_row(
            lines,
            "Time in Dereth",
            format_character_age(i64::from(age)),
        );
    }
    push_info_row(
        lines,
        "Deaths",
        if info.deaths == 0 {
            "Never".to_string()
        } else {
            info.deaths.to_string()
        },
    );
    if info.enlightenment > 0 {
        push_info_row(lines, "Enlightenment", info.enlightenment.to_string());
    }
    push_info_row(lines, "Chess Rank", info.chess_rank.to_string());
    push_info_row(lines, "Fishing Skill", info.fishing_skill.to_string());
    lines.push(CharTabLine::Spacer);

    if !data.attributes.is_empty() {
        let innate = [
            ("Str", AttributeType::StrengthAttr),
            ("End", AttributeType::EnduranceAttr),
            ("Co", AttributeType::CoordinationAttr),
            ("Qu", AttributeType::QuicknessAttr),
            ("Fo", AttributeType::FocusAttr),
            ("Se", AttributeType::SelfAttr),
        ]
        .into_iter()
        .filter_map(|(short, attr)| {
            data.attributes
                .get(&attr)
                .map(|stat| format!("{short} {}", stat.start))
        })
        .collect::<Vec<_>>()
        .join(" / ");
        if !innate.is_empty() {
            lines.push(CharTabLine::Header("INNATE ATTRIBUTES"));
            push_info_row(lines, "Starting", innate);
            lines.push(CharTabLine::Spacer);
        }
    }
}

fn format_unix_utc(timestamp: u32) -> String {
    let secs = u64::from(timestamp);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    // Civil date from Unix epoch days (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02} UTC")
}

fn append_stat_enchantments(
    lines: &mut Vec<CharTabLine>,
    grouped: &mut BTreeMap<AffectedStat, StatEnchantments>,
    stat: AffectedStat,
) {
    if let Some(section) = grouped.remove(&stat) {
        lines.extend(section.rows.into_iter().map(CharTabLine::Enchantment));
    }
}

fn skill_formula_text(skill_table: Option<&SkillTable>, skill_type: SkillType) -> Option<String> {
    let skill_table = skill_table?;
    let skill_base = skill_table.skill_base_hash.get(&(skill_type as u32))?;
    format_skill_formula(&skill_base.formula)
}

fn format_skill_formula(formula: &SkillFormula) -> Option<String> {
    if formula.x == 0 {
        return None;
    }

    let first = attribute_abbreviation(formula.attr1)?;
    let expression = match attribute_abbreviation(formula.attr2) {
        Some(second) => format!("({}+{})", first, second),
        None => first.to_string(),
    };

    if formula.z != 1 {
        Some(format!("{}/{}", expression, formula.z))
    } else {
        Some(expression)
    }
}

fn attribute_abbreviation(attribute_id: u32) -> Option<&'static str> {
    Some(match AttributeType::from_repr(attribute_id)? {
        AttributeType::StrengthAttr => "St",
        AttributeType::EnduranceAttr => "En",
        AttributeType::QuicknessAttr => "Qu",
        AttributeType::CoordinationAttr => "Co",
        AttributeType::FocusAttr => "Fo",
        AttributeType::SelfAttr => "Se",
    })
}

fn format_duration(remaining: Option<f64>) -> String {
    if let Some(remain) = remaining {
        if remain <= 0.0 {
            "0s".to_string()
        } else if remain > 60.0 {
            format!("{}m", (remain / 60.0) as u32)
        } else {
            format!("{}s", remain as u32)
        }
    } else {
        "Inf".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use holtburger_common::Guid;
    use holtburger_dat::file_type::skill_table::{SkillBase, SkillFormula, SkillTable};
    use holtburger_world::stats::{AttributeType, Skill, SkillType, TrainingLevel};
    use std::collections::HashMap;
    use std::sync::Arc;

    fn sample_skill_table() -> SkillTable {
        SkillTable {
            id: SkillTable::FILE_ID,
            skill_base_hash: HashMap::from([(
                SkillType::MeleeDefense as u32,
                SkillBase {
                    description: String::new(),
                    name: "Melee Defense".to_string(),
                    icon_id: 0,
                    trained_cost: 0,
                    specialized_cost: 0,
                    category: 0,
                    chargen_use: 1,
                    min_level: 1,
                    formula: SkillFormula {
                        w: 0,
                        x: 1,
                        y: 0,
                        z: 3,
                        attr1: AttributeType::QuicknessAttr as u32,
                        attr2: AttributeType::CoordinationAttr as u32,
                    },
                    upper_bound: 0.0,
                    lower_bound: 0.0,
                    learn_mod: 0.0,
                    retired: false,
                },
            )]),
        }
    }

    #[test]
    fn skill_formula_text_formats_attribute_shorthands() {
        let table = sample_skill_table();

        assert_eq!(
            skill_formula_text(Some(&table), SkillType::MeleeDefense),
            Some("(Qu+Co)/3".to_string())
        );
    }

    #[test]
    fn get_char_tab_lines_includes_skill_formula_text() {
        let mut data = GameData::default();
        data.player_guid = Some(Guid(1));
        data.skill_table = Some(Arc::new(sample_skill_table()));
        data.skills.insert(
            SkillType::MeleeDefense,
            Skill {
                skill_type: SkillType::MeleeDefense,
                ranks: 0,
                init: 0,
                spent_xp: 0,
                next_rank_xp: None,
                base: 10,
                current: 10,
                training: TrainingLevel::Untrained,
                trained_cost: 0,
                specialized_cost: 0,
            },
        );

        let formula = get_char_tab_lines(&data)
            .into_iter()
            .find_map(|line| match line {
                CharTabLine::Stat { label, formula, .. } if label == "Melee Defense" => {
                    Some(formula)
                }
                _ => None,
            })
            .flatten()
            .expect("melee defense row should exist");

        assert_eq!(formula, "(Qu+Co)/3");
    }
}
