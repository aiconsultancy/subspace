//! Resolve display names only for the current account and organisation.
use gpui_kit::{AppContext as _, Context, Entity};
use subspace_api_client::{
    hub::IssueWriteScope,
    issue_writes::{ChoiceSource, IssueChoice},
};
use subspace_framework::dashboard::menu::{Menu, MenuOption};

use super::{Issues, Tab, section};

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Scope {
    hub: Option<u64>,
    write: Option<IssueWriteScope>,
}

pub(crate) fn scope(board: &Issues) -> Scope {
    Scope {
        hub: board.hub_id,
        write: board.hub.as_ref().and_then(|hub| hub.issue_write_scope()),
    }
}

pub(crate) struct Directory {
    scope: Scope,
    choices: Vec<IssueChoice>,
}

pub(crate) fn directory(board: &Issues) -> Option<&[IssueChoice]> {
    board
        .filter_menu_state
        .people
        .as_ref()
        .filter(|directory| directory.scope == scope(board))
        .map(|directory| directory.choices.as_slice())
}

pub(crate) fn dismiss_stale(
    board: &mut Issues,
    window: &mut gpui_kit::Window,
    cx: &mut Context<Issues>,
) {
    let Some((id, opened)) = &board.filter_menu_state.opened else {
        return;
    };
    if board
        .menu
        .as_ref()
        .is_some_and(|menu| menu.entity_id() != *id)
    {
        board.filter_menu_state.opened = None;
    } else if board.menu.is_none() || *opened != scope(board) {
        board.filter_menu_state.opened = None;
        board.menu = None;
        board.menu_anchors.dismiss(window, cx);
    }
}

pub(super) fn options(issues: &Issues) -> Vec<MenuOption> {
    let people = directory(issues).unwrap_or_default();
    let mut items = Vec::new();
    for (role, heading, all, none, selected) in [
        (
            "assignee",
            "Assignee",
            super::ALL_ASSIGNEES_LABEL,
            "No assignee",
            &issues.filters.assignees,
        ),
        (
            "owner",
            "Owner",
            "All owners",
            "No owner",
            &issues.filters.owners,
        ),
    ] {
        if role == "owner" && !subspace_api_client::capabilities().issue_owners {
            continue;
        }
        let mut add = |value: &str, name: &str| {
            let checked = if value.is_empty() {
                selected.is_empty()
            } else {
                selected.iter().any(|id| id == value)
            };
            items.push(section(&format!("{role}:{value}"), name, heading, checked));
        };
        add("", all);
        add("me", if role == "owner" { "Owned by me" } else { "Me" });
        add("none", none);
        for person in people {
            if role == "assignee" || person.human_id().is_some() {
                add(person.id(), person.name());
            }
        }
    }
    items
}

pub(crate) fn load(
    board: &Issues,
    menu: Entity<Menu>,
    ready: impl FnOnce(&Issues, &Entity<Menu>, &mut Context<Issues>) + 'static,
    cx: &mut Context<Issues>,
) {
    if board.tab == Tab::MyIssues || !subspace_api_client::capabilities().issue_owners {
        return;
    }
    let Some(hub) = board.hub.clone() else { return };
    let opened = scope(board);
    let Some(request) = opened.write.clone() else {
        menu.update(cx, |menu, cx| {
            menu.set_note(Some("People unavailable. Reopen to retry.".into()), cx)
        });
        return;
    };
    cx.spawn(async move |board, cx| {
        let result = cx
            .background_spawn(async move { hub.issue_choices(&request, &ChoiceSource::Assignees) })
            .await;
        let _ = board.update(cx, |board, cx| {
            if board.menu.as_ref() != Some(&menu) || scope(board) != opened {
                return;
            }
            let Ok(choices) = result else {
                menu.update(cx, |menu, cx| {
                    menu.set_note(
                        Some("Could not refresh people. Reopen to retry.".into()),
                        cx,
                    )
                });
                return;
            };
            board.filter_menu_state.people = Some(Directory {
                scope: opened,
                choices,
            });
            ready(board, &menu, cx);
        });
    })
    .detach();
}

pub(super) fn kept(menu: super::FilterMenu, tab: Tab) -> bool {
    !matches!(menu, super::FilterMenu::Assignee)
        || (tab != Tab::MyIssues && subspace_api_client::capabilities().issue_owners)
}

pub(super) fn allowed(issues: &mut Issues, value: &str, cx: &mut Context<Issues>) -> bool {
    if value.starts_with("assignee:") && !subspace_api_client::capabilities().issue_owners {
        issues.filters.assignees.clear();
    }
    !exceeds_limit(&issues.filters, value, cx)
}

pub(crate) fn exceeds_limit(
    filters: &subspace_issues_core::filters::Filters,
    choice: &str,
    cx: &mut Context<Issues>,
) -> bool {
    use subspace_framework::dashboard::{DashboardEvent, Toast};
    let (values, id) = match choice.split_once(':') {
        Some(("owner", id)) => (&filters.owners, id),
        Some(("assignee", id)) => (&filters.assignees, id),
        _ => return false,
    };
    let max = subspace_api_client::ListQuery::MAX_PEOPLE;
    if values.len() < max || id.is_empty() || values.iter().any(|v| v == id) {
        return false;
    }
    cx.emit(DashboardEvent::Toast(Toast::info(format!(
        "Choose up to {max} people per role."
    ))));
    true
}

pub(super) fn named(item: &MenuOption) -> bool {
    item.value.split_once(':').is_some_and(|(role, id)| {
        matches!(role, "assignee" | "owner") && !matches!(id, "" | "me" | "none")
    })
}

pub(super) fn refresh(
    board: &Issues,
    menu: super::FilterMenu,
    entity: Entity<Menu>,
    cx: &mut Context<Issues>,
) {
    if !matches!(menu, super::FilterMenu::Assignee) && !board.layout.compact {
        return;
    }
    load(
        board,
        entity,
        move |board, entity, cx| {
            let items = menu.options(board);
            entity.update(cx, |menu, cx| menu.set_options(items, cx));
        },
        cx,
    );
}
