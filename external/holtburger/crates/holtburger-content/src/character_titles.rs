//! Retail title lookup, adapted from merklejerk/holtburger c31a08cc9 for this DAT reader.
use holtburger_common::legacy_hash::legacy_string_hash;
use holtburger_dat::file_type::{EnumMapper, StringTable};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default)]
pub struct CharacterTitleCatalog {
    pub titles: BTreeMap<u32, String>,
}

impl CharacterTitleCatalog {
    pub const MAPPER: u32 = 0x2200_0041;
    pub const STRINGS: u32 = 0x2300_000e;

    pub fn from_assets(mapper: &EnumMapper, strings: &StringTable) -> Result<Self, &'static str> {
        if mapper.id != Self::MAPPER || strings.id != Self::STRINGS {
            return Err("Unexpected character title resource");
        }
        let mut titles = BTreeMap::new();
        for (&id, token) in &mapper.id_to_string_map {
            if id == 0 {
                continue;
            }
            if !token.is_ascii() {
                return Err("Invalid title token");
            }
            let hash = legacy_string_hash(token.as_bytes());
            if let Some(title) = strings
                .strings
                .get(&hash)
                .and_then(|entry| entry.strings.first())
                .filter(|s| !s.is_empty())
            {
                titles.insert(id, title.clone());
            }
        }
        Ok(Self { titles })
    }

    /// Regenerate with `cargo run -p holtburger-content --example dump_character_titles -- DAT_DIR`.
    pub fn english() -> &'static Self {
        static TABLE: std::sync::OnceLock<CharacterTitleCatalog> = std::sync::OnceLock::new();
        TABLE.get_or_init(|| Self {
            titles: include_str!("../data/character-titles.tsv")
                .lines()
                .filter_map(|s| {
                    let (id, name) = s.split_once('\t')?;
                    Some((id.parse().ok()?, name.to_owned()))
                })
                .collect(),
        })
    }

    pub fn title(&self, id: u32) -> Option<&str> {
        self.titles.get(&id).map(String::as_str)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use holtburger_dat::file_type::StringTableString;

    #[test]
    fn title_uses_first_string_and_ignores_zero_and_missing_records() {
        let mapper = EnumMapper {
            id: CharacterTitleCatalog::MAPPER,
            numbering_type: 0,
            base_enum_map: 0,
            id_to_string_map: [
                (0, "GemSeller".into()),
                (42, "GemSeller".into()),
                (88, "Missing".into()),
            ]
            .into(),
        };
        let strings = StringTable {
            id: CharacterTitleCatalog::STRINGS,
            language: 1,
            strings: [(
                legacy_string_hash(b"GemSeller"),
                StringTableString {
                    data_id: 0,
                    strings: vec!["Gem Seller".into(), "Other".into()],
                    variables: vec![],
                    is_var_name_table_worth_packing: false,
                },
            )]
            .into(),
        };
        let catalog = CharacterTitleCatalog::from_assets(&mapper, &strings).unwrap();
        assert_eq!(catalog.title(42), Some("Gem Seller"));
        assert_eq!(catalog.titles.len(), 1);
    }
}
