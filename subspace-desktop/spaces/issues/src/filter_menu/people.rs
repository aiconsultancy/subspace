//! Resolve display names only for the current account and organisation.
use gpui_kit::{AppContext as _, Context, Entity};
use subspace_api_client::{
    hub::IssueWriteScope,
    issue_writes::{ChoiceSource, IssueChoice},
};
use subspace_framework::dashboard::menu::{Menu, MenuOption};

use super::{Issues, Tab, section};

pub(crate) struct Directory {
    scope: IssueWriteScope,
    choices: Vec<IssueChoice>,
}

pub(super) fn options(issues: &Issues) -> Vec<MenuOption> {
    let people = issues
        .filter_menu_state
        .people
        .as_ref()
        .filter(|d| {
            issues
                .hub
                .as_ref()
                .and_then(|h| h.issue_write_scope())
                .as_ref()
                == Some(&d.scope)
        })
        .map_or(&[][..], |d| d.choices.as_slice());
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
    let Some(scope) = hub.issue_write_scope() else {
        return;
    };
    cx.spawn(async move |board, cx| {
        let request = scope.clone();
        let result = cx
            .background_spawn(async move { hub.issue_choices(&request, &ChoiceSource::Assignees) })
            .await;
        let _ = board.update(cx, |board, cx| {
            if board.menu.as_ref() != Some(&menu)
                || board
                    .hub
                    .as_ref()
                    .and_then(|h| h.issue_write_scope())
                    .as_ref()
                    != Some(&scope)
            {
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
            board.filter_menu_state.people = Some(Directory { scope, choices });
            ready(board, &menu, cx);
        });
    })
    .detach();
}
