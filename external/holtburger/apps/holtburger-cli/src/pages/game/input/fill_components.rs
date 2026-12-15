//! Grammar adapted from merklejerk/holtburger c31a08cc9. The terminal uses
//! the same retail WCID table as the web client and its own per-character file.
use super::GameState;
use crate::types::{AppUiAction, ChatMessageTags, LocalConfirmation, UpdateResult};
use holtburger_common::{
    Guid,
    properties::{PropertyInt, WorldObjectExt, WorldObjectPropertyAccessors},
};
use holtburger_core::ClientCommand;
use holtburger_protocol::messages::trade::actions::ItemProfileActionData;
use std::{collections::BTreeMap, path::PathBuf, sync::OnceLock};

#[derive(Debug, PartialEq, Eq)]
enum ComponentSelector {
    Wcid(u32),
    Name(String),
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SpellComponentCategory {
    Scarab,
    Herb,
    Powder,
    Potion,
    Talisman,
    Taper,
    Pea,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct VendorFillOptions {
    category: Option<SpellComponentCategory>,
    budget: Option<u32>,
}
pub(super) const FILL_COMPONENTS_USAGE: &str = "Usage: /fillcomps [category] [pyreal budget], list [search], set <name or #WCID> <quantity>, or clear.";

#[derive(Debug, PartialEq, Eq)]
enum FillComponentsCommand {
    Fill(VendorFillOptions),
    List(Option<String>),
    Set {
        selector: ComponentSelector,
        quantity: u32,
    },
    Clear,
}

fn parse_fill_components(text: &str) -> Result<Option<FillComponentsCommand>, &'static str> {
    let mut tokens = text.split_whitespace();
    let Some(command) = tokens.next() else {
        return Ok(None);
    };
    if !command.eq_ignore_ascii_case("/fillcomps") && !command.eq_ignore_ascii_case("@fillcomps") {
        return Ok(None);
    }

    let first = tokens.next().map(str::to_ascii_lowercase);
    match first.as_deref() {
        Some("list") => {
            let search = tokens.collect::<Vec<_>>().join(" ");
            return Ok(Some(FillComponentsCommand::List(
                (!search.is_empty()).then_some(search),
            )));
        }
        Some("set") => {
            let words = tokens.collect::<Vec<_>>();
            let Some((quantity, name)) = words.split_last() else {
                return Err(FILL_COMPONENTS_USAGE);
            };
            if name.is_empty() {
                return Err(FILL_COMPONENTS_USAGE);
            }
            let quantity = quantity
                .parse::<u32>()
                .map_err(|_| "Enter a nonnegative whole number for the component target.")?;
            let input = name.join(" ");
            let selector = if let Some(wcid) = input.strip_prefix('#') {
                ComponentSelector::Wcid(
                    wcid.parse::<u32>()
                        .ok()
                        .filter(|&id| id != 0)
                        .ok_or("Use # followed by a positive decimal item template ID.")?,
                )
            } else {
                ComponentSelector::Name(input)
            };
            return Ok(Some(FillComponentsCommand::Set { selector, quantity }));
        }
        _ => {}
    }

    let second = tokens.next();
    if tokens.next().is_some() {
        return Err(FILL_COMPONENTS_USAGE);
    }

    let (category, budget) = match (first.as_deref(), second) {
        (None, None) => (None, None),
        (Some("clear"), None) => return Ok(Some(FillComponentsCommand::Clear)),
        (Some(first), second) => match category(first) {
            Some(category) => (Some(category), second),
            None if second.is_none() => (None, Some(first)),
            None => return Err(FILL_COMPONENTS_USAGE),
        },
        (None, Some(_)) => unreachable!("a second token requires a first token"),
    };
    let budget = budget
        .map(|value| {
            if !value.bytes().all(|byte| byte.is_ascii_digit()) {
                return Err(FILL_COMPONENTS_USAGE);
            }
            value
                .parse::<u32>()
                .ok()
                .filter(|&budget| budget != 0)
                .ok_or("The Fill Components budget must be a positive pyreal amount.")
        })
        .transpose()?;
    Ok(Some(FillComponentsCommand::Fill(VendorFillOptions {
        category,
        budget,
    })))
}

fn category(token: &str) -> Option<SpellComponentCategory> {
    use SpellComponentCategory::*;
    Some(match token {
        "scarab" | "scarabs" => Scarab,
        "herb" | "herbs" => Herb,
        "powder" | "powders" | "powderedgem" | "powderedgems" => Powder,
        "potion" | "potions" | "alchemicalsubstance" | "alchemicalsubstances" => Potion,
        "talisman" | "talismans" => Talisman,
        "taper" | "tapers" => Taper,
        "pea" | "peas" => Pea,
        _ => return None,
    })
}

type Targets = BTreeMap<u32, u32>;
type Catalog = BTreeMap<u32, (String, SpellComponentCategory)>;

fn catalog() -> &'static Catalog {
    use SpellComponentCategory::*;
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        let table: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../holtburger-web/data/spell-components.json"
        )))
        .expect("component catalog");
        let categories = [Scarab, Herb, Powder, Potion, Talisman, Taper, Pea];
        table["components"]
            .as_object()
            .expect("components")
            .values()
            .filter_map(|r| {
                let wcid = u32::try_from(r["wcid"].as_u64()?).ok()?;
                let category = *categories.get(r["category"].as_u64()? as usize)?;
                (wcid != 0).then_some((wcid, (r["name"].as_str()?.to_owned(), category)))
            })
            .collect()
    })
}

fn target_path(state: &GameState) -> anyhow::Result<PathBuf> {
    let dirs = directories::ProjectDirs::from("io.github", "merklejerk", "holtburger")
        .ok_or_else(|| anyhow::anyhow!("No local data folder"))?;
    let id = state
        .data
        .player_guid
        .ok_or_else(|| anyhow::anyhow!("No active character"))?;
    let encode = |s: &str| s.bytes().map(|b| format!("{b:02x}")).collect::<String>();
    let path = dirs
        .data_dir()
        .join("component-targets")
        .join(format!("server-{}", encode(&state.data.world_name)))
        .join(format!("account-{}", encode(&state.data.account_name)))
        .join(format!("{:08x}.json", id.0));
    Ok(path)
}

fn load(path: &std::path::Path) -> anyhow::Result<Targets> {
    match std::fs::read(path) {
        Ok(data) => {
            let targets: Targets = serde_json::from_slice(&data)?;
            anyhow::ensure!(
                targets
                    .iter()
                    .all(|(id, n)| catalog().contains_key(id) && (1..=5000).contains(n)),
                "Stored targets include an unknown component or an invalid quantity"
            );
            Ok(targets)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Targets::new()),
        Err(e) => Err(e.into()),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Line {
    item: Guid,
    wcid: u32,
    quantity: u32,
    cost: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Change {
    Edit {
        before: Targets,
        after: Targets,
    },
    Order {
        vendor: Guid,
        lines: Vec<Line>,
        options: VendorFillOptions,
    },
}

#[derive(Debug, Clone)]
pub struct Review {
    path: PathBuf,
    change: Change,
}

fn quote(
    state: &GameState,
    targets: &Targets,
    options: VendorFillOptions,
) -> anyhow::Result<Change> {
    let vendor = state
        .view
        .vendor
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("Open a component vendor first."))?;
    anyhow::ensure!(
        vendor.alternate_currency_wcid == 0
            && vendor.sell_multiplier.is_finite()
            && vendor.sell_multiplier > 0.,
        "A pyreal vendor is required."
    );
    let mut have = Targets::new();
    for item in state
        .data
        .inventory
        .iter()
        .filter_map(|id| state.data.entities.get(id))
    {
        if let Some(id) = item.wcid {
            let n = have.entry(id).or_default();
            *n = n.saturating_add(item.stack_size());
        }
    }
    let mut budget = options
        .budget
        .unwrap_or(u32::MAX)
        .min(have.get(&273).copied().unwrap_or(0));
    let mut lines = Vec::new();
    for (&wcid, &target) in targets {
        let Some((_, category)) = catalog().get(&wcid) else {
            continue;
        };
        if options.category.is_some_and(|c| c != *category) {
            continue;
        }
        let mut need = target.saturating_sub(have.get(&wcid).copied().unwrap_or(0));
        for item in vendor.items.iter().filter(|r| r.wcid == wcid) {
            if need == 0 || budget == 0 {
                break;
            }
            let value = item.get_int_prop(PropertyInt::Value).unwrap_or(0).max(0) as u32
                / item.stack_size().max(1);
            if value == 0 {
                continue;
            }
            let cost = |n: u32| {
                ((vendor.sell_multiplier * value as f32 * n as f32 - 0.1).ceil() as u32).max(1)
            };
            let mut lo = 0;
            let mut hi = need.min(item.vendor_supply.unwrap_or(need)).min(5000);
            while lo < hi {
                let mid = (lo + hi).div_ceil(2);
                if cost(mid) <= budget {
                    lo = mid;
                } else {
                    hi = mid - 1;
                }
            }
            if lo == 0 {
                continue;
            }
            lines.push(Line {
                item: item.guid,
                wcid,
                quantity: lo,
                cost: cost(lo),
            });
            budget -= cost(lo);
            need -= lo;
        }
    }
    anyhow::ensure!(
        !lines.is_empty(),
        "No missing components are available within the budget and your pyreal balance."
    );
    Ok(Change::Order {
        vendor: vendor.vendor_guid,
        lines,
        options,
    })
}

fn plan(state: &mut GameState, command: FillComponentsCommand) -> anyhow::Result<()> {
    let path = target_path(state)?;
    let targets = load(&path)?;
    let mut after = targets.clone();
    let (change, text) = match command {
        FillComponentsCommand::List(search) => {
            let needle = search.unwrap_or_default().to_lowercase();
            let mut count = 0;
            for (&id, (name, _)) in catalog() {
                if !(needle.is_empty() && targets.contains_key(&id)
                    || !needle.is_empty()
                        && (name.to_lowercase().contains(&needle) || format!("#{id}") == needle))
                {
                    continue;
                }
                let n = targets.get(&id).copied().unwrap_or(0);
                state
                    .chat
                    .log(ChatMessageTags::system(), format!("{name} (#{id}) × {n}"));
                count += 1;
            }
            if count == 0 {
                state.chat.log(
                    ChatMessageTags::system(),
                    "No matching component targets. Use /fillcomps list <search>.".into(),
                );
            }
            return Ok(());
        }
        FillComponentsCommand::Set { selector, quantity } => {
            anyhow::ensure!(quantity <= 5000, "Choose a quantity from 0 to 5000.");
            let id = match selector {
                ComponentSelector::Wcid(id) => id,
                ComponentSelector::Name(input) => {
                    let query = input.to_lowercase();
                    if let Some((&id, _)) = catalog()
                        .iter()
                        .find(|(_, (s, _))| s.eq_ignore_ascii_case(&input))
                    {
                        id
                    } else {
                        let mut hits = catalog()
                            .iter()
                            .filter(|(_, (s, _))| s.to_lowercase().contains(&query));
                        let (&id, _) = hits
                            .next()
                            .ok_or_else(|| anyhow::anyhow!("Unknown component"))?;
                        anyhow::ensure!(
                            hits.next().is_none(),
                            "Ambiguous component. Try /fillcomps list {input}."
                        );
                        id
                    }
                }
            };
            let (name, _) = catalog()
                .get(&id)
                .ok_or_else(|| anyhow::anyhow!("Unknown component #{id}"))?;
            if quantity == 0 {
                after.remove(&id);
            } else {
                after.insert(id, quantity);
            }
            (
                Change::Edit {
                    before: targets,
                    after,
                },
                format!("Set {name} (#{id}) target to {quantity}?"),
            )
        }
        FillComponentsCommand::Clear => (
            Change::Edit {
                before: targets,
                after: Targets::new(),
            },
            "Clear this character’s component targets?".to_owned(),
        ),
        FillComponentsCommand::Fill(options) => {
            let order = quote(state, &targets, options)?;
            let Change::Order { lines, .. } = &order else {
                unreachable!()
            };
            let cost = lines.iter().map(|r| r.cost).sum::<u32>();
            let summary = lines
                .iter()
                .map(|r| format!("{} × {}", r.quantity, catalog()[&r.wcid].0))
                .collect::<Vec<_>>()
                .join(", ");
            (order, format!("Buy for {cost} pyreals? {summary}"))
        }
    };
    state.view.local_confirmation = Some(LocalConfirmation {
        title: " Component restock ".into(),
        text,
        action: AppUiAction::ApproveRestock(Box::new(Review { path, change })).into(),
    });
    Ok(())
}

pub(crate) fn approve(state: &mut GameState, review: Review) -> UpdateResult {
    let mut result = UpdateResult::redraw();
    let applied = (|| -> anyhow::Result<()> {
        anyhow::ensure!(target_path(state)? == review.path, "Character changed");
        let current = load(&review.path)?;
        match review.change {
            Change::Edit { before, after } => {
                anyhow::ensure!(current == before, "Component targets changed. Try again.");
                std::fs::create_dir_all(review.path.parent().unwrap())?;
                let temp = review
                    .path
                    .with_extension(format!("{}.tmp", std::process::id()));
                std::fs::write(&temp, serde_json::to_vec(&after)?)?;
                std::fs::rename(temp, review.path)?;
                state
                    .chat
                    .log(ChatMessageTags::system(), "Component targets saved.".into());
            }
            ref order @ Change::Order {
                vendor,
                ref lines,
                options,
            } => {
                anyhow::ensure!(
                    quote(state, &current, options)? == *order,
                    "The order changed. Review it again."
                );
                result.commands.push(ClientCommand::Buy {
                    vendor,
                    items: lines
                        .iter()
                        .map(|line| ItemProfileActionData {
                            object_guid: line.item,
                            amount: line.quantity as i32,
                        })
                        .collect(),
                });
            }
        }
        Ok(())
    })();
    if let Err(error) = applied {
        state
            .chat
            .log(ChatMessageTags::warning(), error.to_string());
    }
    result
}

pub(super) fn handle(state: &mut GameState, text: &str) -> bool {
    let result = match parse_fill_components(text) {
        Ok(None) => return false,
        Ok(Some(command)) => plan(state, command),
        Err(error) => Err(anyhow::anyhow!(error)),
    };
    if let Err(error) = result {
        state
            .chat
            .log(ChatMessageTags::warning(), error.to_string());
    }
    true
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restock_uses_unit_prices_balance_and_inventory_and_rechecks_the_order() {
        use holtburger_common::{
            position::WorldPosition, properties::WorldObjectPropertyAccessorsMut,
        };
        use holtburger_world::{
            entity::Entity,
            vendor::{CoreVendorItem, VendorState},
        };
        let mut state = GameState::new(Guid(1), "Player".into(), "World".into());
        for (guid, wcid, count) in [(Guid(2), 273, 45), (Guid(3), 689, 3)] {
            let mut item = Entity::new(guid, "Stack".into(), WorldPosition::default());
            item.wcid = Some(wcid);
            item.set_int_prop(PropertyInt::StackSize, count);
            state.data.entities.insert(guid, item);
            state.data.inventory.insert(guid);
        }
        let mut scarab = CoreVendorItem {
            guid: Guid(4),
            wcid: 689,
            vendor_supply: Some(20),
            ..Default::default()
        };
        scarab.properties.ints.insert(PropertyInt::StackSize, 10);
        scarab.properties.ints.insert(PropertyInt::Value, 50);
        state.view.vendor = Some(VendorState {
            vendor_guid: Guid(5),
            items: vec![scarab],
            sell_multiplier: 2.0,
            buy_multiplier: 1.0,
            merchandise_item_types: 0,
            alternate_currency_wcid: 0,
            alternate_currency_amount: 0,
            alternate_currency_name: String::new(),
        });
        let options = VendorFillOptions {
            category: Some(SpellComponentCategory::Scarab),
            budget: None,
        };
        let order = |n, options| quote(&state, &Targets::from([(689, n)]), options);
        let amount = |n, options| {
            let Change::Order { lines, .. } = order(n, options).unwrap() else {
                panic!()
            };
            (lines[0].quantity, lines[0].cost)
        };
        // Three owned, ten pyreals each, forty-five available.
        assert!(order(3, options).is_err());
        assert_eq!(amount(6, options), (3, 30));
        assert_eq!(amount(15, options), (4, 40));
        assert_eq!(
            amount(
                15,
                VendorFillOptions {
                    budget: Some(25),
                    ..options
                }
            ),
            (2, 20)
        );
        let targets = Targets::from([(689, 15)]);
        let reviewed = quote(&state, &targets, options).unwrap();
        state.view.vendor.as_mut().unwrap().items[0].vendor_supply = Some(1);
        assert_ne!(quote(&state, &targets, options).unwrap(), reviewed);
        state.view.vendor.as_mut().unwrap().alternate_currency_wcid = 77;
        assert!(quote(&state, &targets, options).is_err());
    }

    #[test]
    fn parses_target_search_and_multiword_edits() {
        assert_eq!(
            parse_fill_components("/fillcomps list"),
            Ok(Some(FillComponentsCommand::List(None)))
        );
        assert_eq!(
            parse_fill_components("@FillComps list Iron  Scarab"),
            Ok(Some(FillComponentsCommand::List(Some(
                "Iron Scarab".into()
            ))))
        );
        assert_eq!(
            parse_fill_components("/fillcomps set Iron Scarab 200"),
            Ok(Some(FillComponentsCommand::Set {
                selector: ComponentSelector::Name("Iron Scarab".into()),
                quantity: 200,
            }))
        );
        assert_eq!(
            parse_fill_components("/fillcomps set #689 0"),
            Ok(Some(FillComponentsCommand::Set {
                selector: ComponentSelector::Wcid(689),
                quantity: 0,
            }))
        );
        for input in [
            "/fillcomps set",
            "/fillcomps set 2",
            "/fillcomps set #0 2",
            "/fillcomps set Iron Scarab -1",
        ] {
            assert!(parse_fill_components(input).is_err());
        }
    }

    #[test]
    fn accepts_the_h3d_command_forms() {
        for (text, category, budget) in [
            ("/fillcomps", None, None),
            (
                "@FillComps Scarabs",
                Some(SpellComponentCategory::Scarab),
                None,
            ),
            ("/fillcomps 450", None, Some(450)),
            (
                "/fillcomps powderedgems 25",
                Some(SpellComponentCategory::Powder),
                Some(25),
            ),
        ] {
            assert_eq!(
                parse_fill_components(text),
                Ok(Some(FillComponentsCommand::Fill(VendorFillOptions {
                    category,
                    budget
                })))
            );
        }
        assert_eq!(
            parse_fill_components("/fillcomps clear"),
            Ok(Some(FillComponentsCommand::Clear))
        );
        assert_eq!(parse_fill_components("/fillcompsother"), Ok(None));
        for text in [
            "/fillcomps unknown",
            "/fillcomps tapers 0",
            "/fillcomps 10 tapers",
            "/fillcomps clear 50",
            "/fillcomps tapers 4294967296",
        ] {
            assert!(parse_fill_components(text).is_err());
        }
    }
}
