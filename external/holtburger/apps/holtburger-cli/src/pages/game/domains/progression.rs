use super::*;

pub(super) fn reduce_action(_state: &mut GameState, action: AppAction) -> UpdateResult {
    let mut result = UpdateResult::new();

    if let AppAction::SubmitProgression(quote) = action {
        result
            .commands
            .push(ClientCommand::SubmitProgression(quote));
    }

    result
}
