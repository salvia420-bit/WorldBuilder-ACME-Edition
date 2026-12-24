use crossterm::event::{KeyCode, KeyEvent};
use holtburger_protocol::messages::magic::Enchantment;
use ratatui::Frame;
use ratatui::layout::Rect;

use super::render::{CharTabLine, get_char_tab_lines, render_character_tab};
use crate::pages::game::{GameData, ViewState};
use crate::types::{
    AppAction, AppUiAction, ContextView, Interaction, TabController, UpdateResult, Verb,
};

#[derive(Debug, Clone)]
enum CharacterSelection {
    Enchantment(Enchantment),
    Progression(holtburger_core::client::progression::ClientProgressionQuote),
    None,
}

#[derive(Default, Debug, Clone)]
pub struct CharacterTab {
    pub selected_index: usize,
    pub list_state: ratatui::widgets::ListState,
    /// The last price actually drawn on the selected row. A stat, price or
    /// selection change must be rendered before a hotkey can spend it.
    pub(super) shown: Option<(
        usize,
        holtburger_core::client::progression::ClientProgressionQuote,
    )>,
}

impl CharacterTab {
    fn get_selection(&self, data: &GameData) -> CharacterSelection {
        get_selection_at_index(data, self.selected_index).unwrap_or(CharacterSelection::None)
    }

    fn item_count(&self, data: &GameData, _view: &ViewState) -> usize {
        get_char_tab_lines(data).len()
    }
}

impl TabController for CharacterTab {
    fn render(&mut self, f: &mut Frame, data: &GameData, view: &ViewState, area: Rect) {
        render_character_tab(self, f, data, view, area);
    }

    fn get_verbs(
        &self,
        data: &GameData,
        _view: &ViewState,
        _interaction: &Option<Interaction>,
    ) -> Vec<Verb> {
        let target = self.get_selection(data);
        let mut verbs = Vec::new();

        match target {
            CharacterSelection::Enchantment(enchant) => {
                verbs.push(Verb::new(
                    vec![AppAction::ViewDetails {
                        view: ContextView::Enchantment(enchant),
                    }],
                    'd',
                    "Details",
                ));
                verbs.push(Verb::new(
                    vec![AppAction::UiAction {
                        action: AppUiAction::ChangeContextView {
                            view: ContextView::DebugEnchantment(enchant),
                        },
                    }],
                    'g',
                    "Debug",
                ));
            }
            CharacterSelection::Progression(quote)
                if self.shown == Some((self.selected_index, quote)) =>
            {
                let (key, label) = match quote.quote.intent {
                    holtburger_world::progression::ProgressionIntent::Train { .. } => {
                        ('t', "Train")
                    }
                    _ => ('l', "Level Up"),
                };
                verbs.push(Verb::new(AppAction::SubmitProgression(quote), key, label));
            }
            _ => {}
        }
        verbs
    }

    fn handle_input(
        &mut self,
        key: KeyEvent,
        data: &GameData,
        view: &ViewState,
    ) -> Option<UpdateResult> {
        let count = self.item_count(data, view);
        match key.code {
            KeyCode::Down => {
                if count > 0 {
                    self.selected_index = (self.selected_index + 1).min(count - 1);
                }
                Some(UpdateResult::new())
            }
            KeyCode::Up => {
                self.selected_index = self.selected_index.saturating_sub(1);
                Some(UpdateResult::new())
            }
            KeyCode::Home => {
                self.selected_index = 0;
                Some(UpdateResult::new())
            }
            KeyCode::End => {
                if count > 0 {
                    self.selected_index = count - 1;
                }
                Some(UpdateResult::new())
            }
            KeyCode::PageUp => {
                self.selected_index = self.selected_index.saturating_sub(10);
                Some(UpdateResult::new())
            }
            KeyCode::PageDown => {
                if count > 0 {
                    self.selected_index = (self.selected_index + 10).min(count - 1);
                }
                Some(UpdateResult::new())
            }
            KeyCode::Enter | KeyCode::Char(_) => {
                let shortcut = match key.code {
                    KeyCode::Enter => '\r',
                    KeyCode::Char(c) => c,
                    _ => return None,
                };
                let verbs = self.get_verbs(data, view, &view.active_interaction);
                let verb = verbs.into_iter().find(|v| v.shortcut == shortcut)?;
                Some(UpdateResult::new().with_action(verb.action))
            }
            _ => None,
        }
    }
}

fn get_selection_at_index(data: &GameData, index: usize) -> Option<CharacterSelection> {
    let lines = get_char_tab_lines(data);
    lines.get(index).map(|line| match line {
        CharTabLine::Enchantment(e) | CharTabLine::Miscellaneous(e) => {
            let raw = data.player_enchantments.iter().find(|sample| {
                holtburger_world::enchantments::EnchantmentKey::from(*sample) == e.key()
            });
            raw.copied()
                .map(CharacterSelection::Enchantment)
                .unwrap_or(CharacterSelection::None)
        }
        CharTabLine::Stat {
            purchase: super::render::Purchase::Ready(quote),
            ..
        } => CharacterSelection::Progression(*quote),
        _ => CharacterSelection::None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pages::game::GameState;
    use holtburger_common::Guid;
    use holtburger_core::client::progression::{
        ClientProgressionEvaluation, ClientProgressionQuote, ClientProgressionUnavailable,
        ProgressionRows,
    };
    use holtburger_core::{ClientCommand, ClientState, ClientViewEvent};
    use holtburger_world::progression::{
        ProgressionIntent, ProgressionQuote, ProgressionTargetState, StatTarget,
    };
    use holtburger_world::stats::{
        Attribute, AttributeType, CharacterLevelInfo, Skill, SkillType, TrainingLevel,
    };
    use ratatui::{Terminal, backend::TestBackend};

    fn sheet() -> GameState {
        let mut state = GameState::new(Guid(1), "Player".into(), "World".into());
        state.data.level_info = Some(CharacterLevelInfo {
            unspent_xp: 10000,
            unspent_skill_points: 2,
            ..Default::default()
        });
        state.data.attributes.insert(
            AttributeType::StrengthAttr,
            Attribute {
                attr_type: AttributeType::StrengthAttr,
                ranks: 1,
                start: 10,
                spent_xp: 100,
                next_rank_xp: Some(110),
                base: 11,
                current: 11,
            },
        );
        state.data.skills.insert(
            SkillType::MeleeDefense,
            Skill {
                skill_type: SkillType::MeleeDefense,
                ranks: 0,
                init: 0,
                spent_xp: 0,
                next_rank_xp: None,
                current: 0,
                base: 0,
                training: TrainingLevel::Untrained,
                trained_cost: 12,
                specialized_cost: 0,
            },
        );
        state
    }

    fn publish(
        state: &mut GameState,
        intent: ProgressionIntent,
        price: u32,
    ) -> ClientProgressionQuote {
        let train = matches!(intent, ProgressionIntent::Train { .. });
        let level = state.data.level_info.as_ref().unwrap();
        let quote = ClientProgressionQuote {
            scope_id: 2,
            quote: ProgressionQuote {
                character: Guid(1),
                intent,
                target_state: if train {
                    ProgressionTargetState {
                        ranks: 0,
                        spent_xp: 0,
                        training: Some(TrainingLevel::Untrained),
                    }
                } else {
                    ProgressionTargetState {
                        ranks: 1,
                        spent_xp: 100,
                        training: None,
                    }
                },
                resulting_ranks: if train { 0 } else { 2 },
                xp_spent: if train { 0 } else { price },
                credits_spent: if train { price } else { 0 },
                available_xp: level.unspent_xp,
                available_credits: level.unspent_skill_points,
            },
        };
        let mut rows = ProgressionRows::new();
        rows.insert(
            intent.target(),
            ClientProgressionEvaluation {
                intent,
                result: Ok(quote),
            },
        );
        state.handle_view_event(ClientViewEvent::PlayerProgressionUpdated { rows: rows.into() });
        quote
    }

    fn draw(tab: &mut CharacterTab, state: &GameState) -> String {
        let mut terminal = Terminal::new(TestBackend::new(100, 28)).unwrap();
        terminal
            .draw(|frame| tab.render(frame, &state.data, &state.view, frame.area()))
            .unwrap();
        terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect()
    }

    #[test]
    fn progression_hotkeys_use_the_last_rendered_quote_and_disable_while_pending() {
        let mut state = sheet();
        let mut tab = CharacterTab::default();
        let target = StatTarget::Attribute(AttributeType::StrengthAttr);
        let raise = ProgressionIntent::Raise { target, ranks: 1 };
        let train = ProgressionIntent::Train {
            skill: SkillType::MeleeDefense,
        };
        for (intent, key, price, label) in [(raise, 'l', 1325, "1325 XP"), (train, 't', 2, "2 SP")]
        {
            let expected = publish(&mut state, intent, price);
            tab.selected_index = get_char_tab_lines(&state.data).iter().position(|line| {
                matches!(line, CharTabLine::Stat { stat_type: Some(stat), .. } if *stat == intent.target())
            }).unwrap();
            assert!(tab.get_verbs(&state.data, &state.view, &None).is_empty());
            assert!(draw(&mut tab, &state).contains(label));
            let verbs = tab.get_verbs(&state.data, &state.view, &None);
            assert_eq!(verbs.len(), 1);
            assert_eq!(verbs[0].shortcut, key);
            let result = state.handle_action(verbs[0].action.clone()).unwrap();
            assert!(matches!(result.commands.as_slice(),
                [ClientCommand::SubmitProgression(q)] if *q == expected));

            let mut rows = ProgressionRows::new();
            rows.insert(
                intent.target(),
                ClientProgressionEvaluation {
                    intent,
                    result: Err(ClientProgressionUnavailable::AwaitingTargetUpdate),
                },
            );
            state
                .handle_view_event(ClientViewEvent::PlayerProgressionUpdated { rows: rows.into() });
            assert!(tab.get_verbs(&state.data, &state.view, &None).is_empty());
            assert!(draw(&mut tab, &state).contains("Awaiting server"));
        }
    }

    #[test]
    fn progression_new_price_character_and_session_must_be_visible_before_a_spend() {
        let mut state = sheet();
        let target = StatTarget::Attribute(AttributeType::StrengthAttr);
        let intent = ProgressionIntent::Raise { target, ranks: 1 };
        let mut tab = CharacterTab::default();
        publish(&mut state, intent, 20);
        tab.selected_index = get_char_tab_lines(&state.data).iter().position(|line| {
            matches!(line, CharTabLine::Stat { stat_type: Some(stat), .. } if *stat == target)
        }).unwrap();
        draw(&mut tab, &state);
        publish(&mut state, intent, 21);
        assert!(tab.get_verbs(&state.data, &state.view, &None).is_empty());
        draw(&mut tab, &state);
        assert_eq!(tab.get_verbs(&state.data, &state.view, &None).len(), 1);
        state.data.level_info.as_mut().unwrap().unspent_xp -= 1;
        assert!(tab.get_verbs(&state.data, &state.view, &None).is_empty());
        state.data.level_info.as_mut().unwrap().unspent_xp += 1;
        state.data.player_guid = Some(Guid(2));
        assert!(tab.get_verbs(&state.data, &state.view, &None).is_empty());
        state.handle_view_event(ClientViewEvent::StatusUpdate {
            state: ClientState::Disconnected,
        });
        assert!(state.data.progression.is_empty());
    }
}
