//! Regenerate the shared title table from the same portal and language DATs as the game.
use anyhow::{Context, Result};
use holtburger_content::CharacterTitleCatalog;
use holtburger_dat::DatDatabase;
use holtburger_dat::file_type::{EnumMapper, StringTable};
use std::io::Cursor;

fn main() -> Result<()> {
    let root = std::env::args_os()
        .nth(1)
        .context("Pass the folder containing the client DATs")?;
    let root = std::path::PathBuf::from(root);
    let a = DatDatabase::new(root.join("client_portal.dat"))?;
    let b = DatDatabase::new(root.join("client_local_English.dat"))?;
    let mapper = EnumMapper::read_le(&mut Cursor::new(a.get_file(CharacterTitleCatalog::MAPPER)?))?;
    let strings = StringTable::unpack(&b.get_file(CharacterTitleCatalog::STRINGS)?)?;
    let catalog =
        CharacterTitleCatalog::from_assets(&mapper, &strings).map_err(anyhow::Error::msg)?;
    anyhow::ensure!(!catalog.titles.is_empty(), "No titles found");
    for (id, name) in catalog.titles {
        anyhow::ensure!(!name.contains(['\t', '\r', '\n']), "Invalid title {id}");
        println!("{id}\t{name}");
    }
    Ok(())
}
