//! TUI-owned recall syntax; destination behavior remains in core.

use anyhow::{Result, bail};
use holtburger_core::ClientCommand;

/// Recognize retail travel commands before sending ordinary speech to ACE.
/// Unknown commands remain server chat; malformed recognized recalls fail locally.
pub(super) fn parse_recall_command(text: &str) -> Result<Option<ClientCommand>> {
    let Some(command) = text.trim().strip_prefix(['@', '/']) else {
        return Ok(None);
    };
    let mut words = command.split_whitespace();
    let Some(verb) = words.next() else {
        return Ok(None);
    };
    let destination = match verb.to_ascii_lowercase().as_str() {
        "lifestone" | "lif" | "ls" => ClientCommand::RecallLifestone,
        "marketplace" | "mar" | "mp" => ClientCommand::TeleportToMarketplace,
        "pkarena" | "pka" => ClientCommand::TeleportToPkArena,
        "pklarena" | "pla" | "arena" => ClientCommand::TeleportToPklArena,
        "hor" | "hr" => ClientCommand::RecallHouse,
        "hom" | "hoa" | "hq" => ClientCommand::RecallAllegianceHousing,
        "house" | "hou" => match words.next().map(str::to_ascii_lowercase).as_deref() {
            Some("recall" | "re") => ClientCommand::RecallHouse,
            Some("mansion_recall" | "alleg_recall" | "ma") => {
                ClientCommand::RecallAllegianceHousing
            }
            _ => return Ok(None),
        },
        "allegiance" | "all" => match words.next().map(str::to_ascii_lowercase).as_deref() {
            // Retail dispatches hometown immediately, without checking trailing arguments.
            Some("hometown" | "ho") => return Ok(Some(ClientCommand::RecallAllegianceHometown)),
            _ => return Ok(None),
        },
        _ => return Ok(None),
    };
    if words.next().is_some() {
        bail!("Recall commands do not accept extra arguments");
    }
    Ok(Some(destination))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retail_recall_aliases_preserve_unrelated_server_commands() {
        use ClientCommand::*;
        for (expected, verbs) in [
            (RecallLifestone, &["ls", "lif", "lifestone"][..]),
            (TeleportToMarketplace, &["mp", "mar", "marketplace"]),
            (RecallHouse, &["hr", "hor", "house recall", "hou re"]),
            (
                RecallAllegianceHousing,
                &[
                    "hom",
                    "hoa",
                    "house mansion_recall",
                    "house alleg_recall",
                    "hou ma",
                    "hq",
                ],
            ),
            (RecallAllegianceHometown, &["allegiance hometown", "all ho"]),
            (TeleportToPkArena, &["pkarena", "pka"]),
            (TeleportToPklArena, &["pklarena", "pla", "arena"]),
        ] {
            for verb in verbs {
                for prefix in ['@', '/'] {
                    let line = format!("  {prefix}{}  ", verb.to_uppercase());
                    let cmd = parse_recall_command(&line).unwrap().unwrap();
                    assert_eq!(
                        std::mem::discriminant(&cmd),
                        std::mem::discriminant(&expected),
                        "{line}"
                    );
                }
            }
        }
        for unrelated in [
            "@house guest add Someone",
            "@allegiance info",
            "meet me at @ls",
        ] {
            assert!(parse_recall_command(unrelated).unwrap().is_none());
        }
        assert!(parse_recall_command("@ls extra").is_err());
        assert!(parse_recall_command("@house recall extra").is_err());
    }
}
