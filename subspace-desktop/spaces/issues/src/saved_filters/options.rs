use super::{Issues, Saved, Tab, current, read};
use gpui_kit::Context;
use subspace_framework::dashboard::menu::MenuOption;

const MAX_NAME: usize = 48;
const MAX_SAVED: usize = 40;

pub(super) fn hint(saved: &Saved, name: &str) -> Option<&'static str> {
    if name.chars().count() > MAX_NAME || name.chars().any(char::is_control) {
        Some("Use up to 48 characters on one line.")
    } else if saved.len() >= MAX_SAVED {
        Some("Remove a filter to save another.")
    } else if name.is_empty() {
        Some("Type a name to save or remove a filter.")
    } else {
        None
    }
}

pub(super) fn options(saved: &Saved, choices: &[String], name: &str) -> Vec<MenuOption> {
    let query = name.to_lowercase();
    let mut items = Vec::new();
    let mut remove = None;
    for (label, values) in saved {
        let lower = label.to_lowercase();
        if lower.contains(&query) {
            items.push(
                MenuOption::new(format!("apply:{label}"), label.clone()).checked(values == choices),
            );
        }
        if lower == query {
            remove = Some(MenuOption::new(
                format!("remove:{label}"),
                format!("Remove “{label}”"),
            ));
        }
    }
    if let Some(item) = remove {
        items.push(item);
    } else if hint(saved, name).is_none() {
        items.push(MenuOption::new(
            format!("save:{name}"),
            format!("Save as “{name}”"),
        ));
    }
    items
}

fn named(values: &[String]) -> bool {
    values.iter().any(|value| {
        value.split_once(':').is_some_and(|(role, id)| {
            matches!(role, "assignee" | "owner") && !matches!(id, "" | "me" | "none")
        })
    })
}

pub(super) fn needs_directory(board: &Issues, saved: &Saved) -> bool {
    crate::filter_menu::people::directory(board).is_none()
        && board.tab != Tab::MyIssues
        && subspace_api_client::capabilities().issue_owners
        && saved.values().any(|values| named(values))
}

type Picker = gpui_kit::Entity<subspace_framework::dashboard::menu::Menu>;

pub(super) fn directory_ready(board: &Issues, menu: &Picker, cx: &mut Context<Issues>) {
    if let Some(key) = &board.filter_menu_state.saved_scope {
        refresh(board, menu, &read(key, cx), cx);
    }
}

pub(super) fn rows(board: &Issues, saved: &Saved) -> Vec<MenuOption> {
    let name = &board.filter_menu_state.saved_query;
    let mut items = options(saved, &current(board), name);
    // The menu keeps its highlighted row by position. Append rows that
    // need the directory so a late reply cannot change what Enter picks.
    let wait = needs_directory(board, saved);
    let requires_people = |item: &subspace_framework::dashboard::menu::MenuOption| {
        item.value
            .strip_prefix("apply:")
            .and_then(|label| saved.get(label))
            .is_some_and(|values| named(values))
    };
    if wait {
        items.retain(|item| !requires_people(item));
    } else {
        items.sort_by_key(requires_people);
    }
    items
}

pub(super) fn refresh(board: &Issues, menu: &Picker, saved: &Saved, cx: &mut Context<Issues>) {
    let name = &board.filter_menu_state.saved_query;
    let items = rows(board, saved);
    let note = if needs_directory(board, saved) {
        Some("Loading people…")
    } else {
        hint(saved, name)
    };
    menu.update(cx, |menu, cx| {
        menu.set_options(items, cx);
        menu.set_note(note.map(Into::into), cx);
    });
}
