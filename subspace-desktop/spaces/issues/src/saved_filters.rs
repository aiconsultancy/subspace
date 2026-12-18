//! Named combinations of existing filter choices. Keep neither the search
//! text nor a copy of the results. Only replay choices still on the menu.
use std::collections::BTreeMap;

use gpui_kit::{AnyElement, App, Context, Window};
use subspace_framework::dashboard::action::menu_button;
use subspace_framework::dashboard::menu::{MenuContents, MenuEvent};
use subspace_framework::dashboard::{DashboardEvent, Toast, prefs};
use subspace_framework::lucide::IconName;
use subspace_issues_core::filters::Filters;

use crate::Issues;
use crate::model::{ProjectScope, Tab};

mod options;
use options::{hint, options};

const ANCHOR: &str = "issues-saved-filters";
const LABEL: &str = "Saved issue filters";
type Saved = BTreeMap<String, Vec<String>>;

pub(crate) fn button(issues: &Issues, cx: &mut Context<Issues>) -> AnyElement {
    let button = menu_button(ANCHOR, IconName::Star, "Saved", false)
        .accessibility_label(LABEL)
        .on_click(cx.listener(|board, _, window, cx| open(board, window, cx)));
    issues.menu_anchors.trigger(ANCHOR, button, cx)
}

fn scope(issues: &Issues) -> Option<String> {
    let namespace = issues.hub.as_ref()?.preference_namespace()?;
    let project = match &issues.project {
        ProjectScope::AllProjects => None,
        ProjectScope::Project(key) => Some(&issues.projects.iter().find(|p| &p.key == key)?.id),
    };
    let list = serde_json::to_string(&(&issues.initiative_id, project, issues.tab.key())).ok()?;
    Some(format!("issues.filters.{namespace}.{list}"))
}

/// A sign-out or a new initiative can arrive while a picker is open.
pub(crate) fn dismiss_stale(issues: &mut Issues, window: &mut Window, cx: &mut Context<Issues>) {
    if issues.filter_menu_state.saved_scope.is_none() {
        return;
    }
    if issues
        .menu
        .as_ref()
        .is_none_or(|menu| menu.read(cx).label().as_str() != LABEL)
    {
        issues.filter_menu_state.saved_scope = None;
    } else if issues.filter_menu_state.saved_scope != scope(issues) {
        issues.filter_menu_state.saved_scope = None;
        issues.menu_anchors.dismiss(window, cx);
    }
}

fn read(key: &str, cx: &App) -> Saved {
    prefs::get(cx, key)
        .and_then(|json| serde_json::from_str(&json).ok())
        .unwrap_or_default()
}

pub(crate) fn open(issues: &mut Issues, window: &mut Window, cx: &mut Context<Issues>) {
    let Some(key) = scope(issues) else {
        cx.emit(DashboardEvent::Toast(Toast::info(
            "Wait for the project to load.",
        )));
        return;
    };
    let saved = read(&key, cx);
    issues.filter_menu_state.saved_query.clear();
    let wait = needs_directory(issues, &saved);
    let contents =
        MenuContents::new(LABEL, "Find or name a filter", Vec::new()).owner_filtered(true);
    let anchor = issues.menu_anchors.anchor(ANCHOR, cx);
    let Some(menu) = issues.menu_anchors.open(anchor, contents, window, cx) else {
        return;
    };
    refresh(issues, &menu, &saved, cx);
    issues.filter_menu_state.saved_scope = Some(key.clone());
    cx.subscribe(&menu, move |board, entity, event: &MenuEvent, cx| {
        if board.menu.as_ref() != Some(&entity) {
            return;
        }
        match event {
            MenuEvent::Query(query) => {
                board.filter_menu_state.saved_query = query.trim().to_owned();
                refresh(board, &entity, &saved, cx);
                return;
            }
            MenuEvent::Pick(value) if scope(board).as_ref() == Some(&key) => {
                pick(board, &key, value, &current(board), cx);
            }
            _ => {}
        }
        board.filter_menu_state.saved_scope = None;
        board.menu = None;
        cx.notify();
    })
    .detach();
    issues.menu = Some(menu.clone());
    if wait {
        crate::filter_menu::people::load(issues, menu, directory_ready, cx);
    }
    cx.notify();
}

fn named(values: &[String]) -> bool {
    values.iter().any(|value| {
        value.split_once(':').is_some_and(|(role, id)| {
            matches!(role, "assignee" | "owner") && !matches!(id, "" | "me" | "none")
        })
    })
}

fn needs_directory(board: &Issues, saved: &Saved) -> bool {
    board.filter_menu_state.people.is_none()
        && board.tab != Tab::MyIssues
        && subspace_api_client::capabilities().issue_owners
        && saved.values().any(|values| named(values))
}

type Picker = gpui_kit::Entity<subspace_framework::dashboard::menu::Menu>;

fn directory_ready(board: &Issues, menu: &Picker, cx: &mut Context<Issues>) {
    if let Some(key) = &board.filter_menu_state.saved_scope {
        refresh(board, menu, &read(key, cx), cx);
    }
}

fn refresh(board: &Issues, menu: &Picker, saved: &Saved, cx: &mut Context<Issues>) {
    let name = &board.filter_menu_state.saved_query;
    let mut items = options(saved, &current(board), name);
    let note = if needs_directory(board, saved) {
        items.retain(|item| {
            !item
                .value
                .strip_prefix("apply:")
                .and_then(|label| saved.get(label))
                .is_some_and(|values| named(values))
        });
        Some("Loading people…")
    } else {
        hint(saved, name)
    };
    menu.update(cx, |menu, cx| {
        menu.set_options(items, cx);
        menu.set_note(note.map(Into::into), cx);
    });
}

fn current(issues: &Issues) -> Vec<String> {
    crate::filter_menu::all(issues)
        .into_iter()
        .filter(|option| option.checked)
        .filter(|option| issues.tab != Tab::MyIssues || !option.value.starts_with("assignee:"))
        .map(|option| option.value.to_string())
        .collect()
}

fn pick(issues: &mut Issues, key: &str, value: &str, choices: &[String], cx: &mut Context<Issues>) {
    let Some((action, name)) = value.split_once(':') else {
        return;
    };
    let mut saved = read(key, cx);
    match action {
        "apply" => {
            if let Some(values) = saved.get(name) {
                apply(issues, values, cx);
            }
            return;
        }
        "save" if hint(&saved, name).is_none() && !saved.contains_key(name) => {
            let selected = issues.filters.assignees.len() + issues.filters.owners.len();
            let available = choices
                .iter()
                .filter(|choice| {
                    choice.split_once(':').is_some_and(|(key, value)| {
                        matches!(key, "assignee" | "owner") && !value.is_empty()
                    })
                })
                .count();
            if available != selected {
                cx.emit(DashboardEvent::Toast(Toast::info(
                    "Some people are unavailable. Check the people filter before saving.",
                )));
                return;
            }
            saved.insert(name.to_owned(), choices.to_vec());
        }
        "remove" => {
            saved.remove(name);
        }
        _ => return,
    }
    if saved.is_empty() {
        prefs::remove(cx, key);
    } else if let Ok(json) = serde_json::to_string(&saved) {
        prefs::set(cx, key, json);
    }
    let message = if action == "save" {
        "Filter saved"
    } else {
        "Filter removed"
    };
    cx.emit(DashboardEvent::Toast(Toast::info(message)));
}

fn apply(issues: &mut Issues, values: &[String], cx: &mut Context<Issues>) {
    let options = crate::filter_menu::all(issues);
    let mut filters = Filters::default();
    for value in values {
        if !options.iter().any(|o| o.value.as_str() == value) {
            cx.emit(DashboardEvent::Toast(Toast::info(
                "A saved option is no longer available. Check the filters.",
            )));
            return;
        }
        filters.pick(value);
    }
    issues.filters = filters;
    issues.rescope(cx);
}
