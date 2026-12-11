//! The navigator and its rows, shared by the list and the issue page.

use gpui_kit::{ClickEvent, Context};
use subspace_framework::dashboard::badge;
use subspace_framework::dashboard::overflow_toolbar::OverflowUnit;
use subspace_framework::dashboard::workspace::{NavRow, Navigator};
use subspace_framework::lucide::IconName;
use subspace_issues_core::model::teams;

use crate::model::ProjectScope;
use crate::navigator::{self, Entry, View};
use crate::{Issues, pickers};

/// The navigator: the Space's name, with the NETT organisation and New
/// issue in its header, then the views, the projects in scope and the
/// initiatives.
pub(crate) fn navigator(issues: &Issues, cx: &mut Context<Issues>) -> Navigator {
    let mut navigator = Navigator::new("Issues");
    if let Some(organisation) = crate::organisation::button(issues, cx) {
        navigator = navigator.action(organisation);
    }
    if issues.can_create_issue() {
        navigator = navigator.overflow_action(new_issue(cx));
    }
    navigator = navigator.section("Views").rows(view_rows(issues, cx));
    let projects = project_rows(issues, cx);
    if !projects.is_empty() {
        let title = if teams() { "Teams" } else { "Projects" };
        navigator = navigator.section(title).rows(projects);
    }
    let initiatives = initiative_rows(issues, cx);
    if !initiatives.is_empty() {
        navigator = navigator.section("Initiatives").rows(initiatives);
    }
    navigator
}

fn new_issue(cx: &Context<Issues>) -> OverflowUnit {
    let on_click = cx.listener(|this, _, window, cx| this.open_issue_editor(false, window, cx));
    OverflowUnit::icon_button(
        "issues-nav-new",
        IconName::Plus,
        "New issue",
        move |window, cx| {
            on_click(&ClickEvent::default(), window, cx);
        },
    )
}

/// The Inbox where the service has one, then My issues, Active, Backlog,
/// All issues and Activity, the current one selected. A row makes the same
/// change as its key, `i` and `1` to `5`.
fn view_rows(issues: &Issues, cx: &Context<Issues>) -> Vec<NavRow> {
    let inbox = issues.inbox.available();
    navigator::views(issues.view(), issues.listing.my_issues_count(), inbox)
        .into_iter()
        .map(|entry| {
            let view = entry.view;
            let row = NavRow::new(format!("issues-nav-view:{}", view.key()), view.label())
                .icon(view.icon())
                .selected(entry.selected)
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.choose_view(view, window, cx);
                }));
            match entry.count {
                Some(count) => row.count(count),
                None if view == View::Inbox => inbox_badge(issues, row, cx),
                None => row,
            }
        })
        .collect()
}

/// The Inbox row: strong, with the count of important unread notifications
/// and a red `@` while a mention or assignment waits.
fn inbox_badge(issues: &Issues, row: NavRow, cx: &Context<Issues>) -> NavRow {
    let important = issues.inbox.important();
    if important == 0 {
        return row;
    }
    let tokens = subspace_framework::dashboard::Tokens::current(cx);
    let mention = issues.inbox.mention_waiting();
    row.strong(true)
        .trailing(badge::attention(important, mention, &tokens))
}

/// The projects the project picker offers, under Projects (Teams in NETT).
fn project_rows(issues: &Issues, cx: &Context<Issues>) -> Vec<NavRow> {
    let entries = navigator::projects(pickers::scoped_options(issues), &issues.project);
    entries
        .into_iter()
        .map(|entry| project_row(entry, cx))
        .collect()
}

fn project_row(entry: Entry, cx: &Context<Issues>) -> NavRow {
    let project = ProjectScope::from_key(&entry.value);
    let icon = if project == ProjectScope::AllProjects {
        IconName::Folders
    } else {
        IconName::Folder
    };
    NavRow::new(format!("issues-nav-project:{}", entry.value), entry.label)
        .icon(icon)
        .selected(entry.selected)
        .on_click(cx.listener(move |this, _, window, cx| {
            this.choose_project(project.clone(), window, cx);
        }))
}

/// The initiative picker's choices, once there is one to make.
fn initiative_rows(issues: &Issues, cx: &Context<Issues>) -> Vec<NavRow> {
    let options = issues.initiatives.read(cx).menu().options;
    let entries = navigator::initiatives(&options);
    entries
        .into_iter()
        .map(|entry| initiative_row(entry, cx))
        .collect()
}

fn initiative_row(entry: Entry, cx: &Context<Issues>) -> NavRow {
    let value = entry.value.clone();
    NavRow::new(
        format!("issues-nav-initiative:{}", entry.value),
        entry.label,
    )
    .icon(IconName::Users)
    .selected(entry.selected)
    .on_click(cx.listener(move |this, _, window, cx| {
        this.choose_initiative(&value, window, cx);
    }))
}
