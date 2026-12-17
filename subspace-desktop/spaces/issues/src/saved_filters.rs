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
    if issues.saved_filter_scope.is_none() {
        return;
    }
    if issues
        .menu
        .as_ref()
        .is_none_or(|menu| menu.read(cx).label().as_str() != LABEL)
    {
        issues.saved_filter_scope = None;
    } else if issues.saved_filter_scope != scope(issues) {
        issues.saved_filter_scope = None;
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
    let choices = current(issues);
    let contents = MenuContents::new(
        LABEL,
        "Find or name a filter",
        options(&saved, &choices, ""),
    )
    .owner_filtered(true);
    let anchor = issues.menu_anchors.anchor(ANCHOR, cx);
    let Some(menu) = issues.menu_anchors.open(anchor, contents, window, cx) else {
        return;
    };
    menu.update(cx, |menu, cx| {
        menu.set_note(hint(&saved, "").map(Into::into), cx)
    });
    issues.saved_filter_scope = Some(key.clone());
    cx.subscribe(&menu, move |board, entity, event: &MenuEvent, cx| {
        if board.menu.as_ref() != Some(&entity) {
            return;
        }
        match event {
            MenuEvent::Query(query) => {
                let items = options(&saved, &choices, query.trim());
                entity.update(cx, |menu, cx| {
                    menu.set_options(items, cx);
                    menu.set_note(hint(&saved, query.trim()).map(Into::into), cx);
                });
                return;
            }
            MenuEvent::Pick(value) if scope(board).as_ref() == Some(&key) => {
                pick(board, &key, value, &choices, cx);
            }
            _ => {}
        }
        board.saved_filter_scope = None;
        board.menu = None;
        cx.notify();
    })
    .detach();
    issues.menu = Some(menu);
    cx.notify();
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
