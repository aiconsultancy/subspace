use super::Saved;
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
