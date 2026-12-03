//! Completion items for a person's nick and any verified fleet role.

use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::dashboard::chat_input::completion::CompletionItem;

use super::{Person, Suggestion, fold};

/// The most people one list offers; typing narrows the rest.
const PEOPLE_LIMIT: usize = 50;

/// People whose nick starts with `query`, ignoring case, each inserted
/// after `sigil` with a space to type on.
pub(super) fn suggestions(
    people: &[Person],
    query: &str,
    sigil: &str,
    universe: FleetUniverse,
) -> Vec<Suggestion> {
    let query = fold(query);
    people
        .iter()
        .filter(|person| fold(&person.nick).starts_with(&query))
        .take(PEOPLE_LIMIT)
        .map(|person| {
            Suggestion::insert(
                person_item(person, universe),
                format!("{sigil}{} ", person.nick),
            )
        })
        .collect()
}

/// A person's row: the channel prefix and the fleet rank as the trailing
/// mark, as the member list notes them, such as `@ · captain`.
fn person_item(person: &Person, universe: FleetUniverse) -> CompletionItem {
    let rank = match person.prefix {
        Some('~' | '&' | '@' | '%') => ", operator",
        Some('+') => ", voiced",
        _ => "",
    };
    let fleet = person
        .rank
        .map(|rank| format!(", {}", rank.note(universe)))
        .unwrap_or_default();
    let away = if person.away { ", away" } else { "" };
    let prefix = person.prefix.map(String::from);
    let mark: Vec<String> = prefix
        .into_iter()
        .chain(person.rank.map(|rank| rank.note(universe).to_owned()))
        .collect();
    CompletionItem::person(person.nick.clone(), mark.join(" · "), person.away)
        .spoken(format!("{}{rank}{fleet}{away}", person.nick))
}
