//! The shared initiative picker and its project scope in Issues. Issues
//! shows the one initiative selected for every Space, and only its
//! projects. Someone who belongs to no initiative sees why, and no
//! projects.

use gpui_kit::{App, Context, Entity, Subscription, Window};
use subspace_api_client::initiatives::Catalog;
use subspace_api_client::model::Project;

use crate::{Issues, model::ProjectScope};

mod picker;
pub(crate) use picker::{button, command};

pub(crate) fn connect(
    window: &Window,
    cx: &mut Context<Issues>,
) -> (Entity<Catalog>, Option<String>, Subscription) {
    let catalog = Catalog::shared(cx);
    let selected = selected_id(catalog.read(cx));
    let window = window.window_handle();
    let revision = std::cell::Cell::new(catalog.read(cx).revision());
    let subscription = cx.observe(&catalog, move |board, catalog, cx| {
        let catalog = catalog.read(cx);
        let initiative = selected_id(catalog);
        let shut_out = excluded(catalog);
        if revision.replace(catalog.revision()) != catalog.revision() {
            dismiss_scope_menu(board, window, cx);
        }
        let shut_out_changed = std::mem::replace(&mut board.not_a_member, shut_out) != shut_out;
        let same_initiative = board.initiative_id == initiative;
        initiative_changed(board, initiative, cx);
        if shut_out_changed && same_initiative {
            scope_changed(board, cx);
        }
    });
    (catalog, selected, subscription)
}

fn selected_id(catalog: &Catalog) -> Option<String> {
    catalog.selected().map(|initiative| initiative.id.clone())
}

/// Whether the person belongs to no initiative where the API scopes the
/// tracker by them, so Issues shows why and no projects.
pub(crate) fn excluded(catalog: &Catalog) -> bool {
    subspace_api_client::initiatives::not_a_member(subspace_api_client::capabilities(), catalog)
}

fn dismiss_scope_menu(board: &Issues, window: gpui_kit::AnyWindowHandle, cx: &mut Context<Issues>) {
    let Some(menu) = board.menu.as_ref() else {
        return;
    };
    if !matches!(
        menu.read(cx).label().as_str(),
        "Initiative" | "Project" | "Team"
    ) {
        return;
    }
    let menu_id = menu.entity_id();
    let owner = board.weak.clone();
    let app: &mut App = cx;
    app.defer(move |cx| {
        _ = window.update(cx, |_, window, cx| {
            _ = owner.update(cx, |board, cx| {
                if board
                    .menu
                    .as_ref()
                    .is_some_and(|menu| menu.entity_id() == menu_id)
                {
                    board.menu_anchors.dismiss(window, cx);
                    board.menu = None;
                    cx.notify();
                }
            });
        });
    });
}

pub(crate) fn refresh(issues: &Issues, cx: &mut Context<Issues>) {
    issues.initiatives.update(cx, Catalog::refresh);
}

fn initiative_changed(issues: &mut Issues, initiative: Option<String>, cx: &mut Context<Issues>) {
    if issues.initiative_id == initiative {
        cx.notify();
        return;
    }
    let current = match (no_initiative_projects(issues), initiative.is_none()) {
        (true, true) => saved_project(cx),
        (true, false) => None,
        (false, _) => Some(issues.project.clone()),
    };
    issues.initiative_id = initiative;
    let choice = scoped_project(issues, current);
    if issues.project != choice {
        issues.set_list_project(choice);
    }
    scope_changed(issues, cx);
}

/// Reads the list again for a new scope, or, for one with no projects,
/// leaves nothing live.
fn scope_changed(issues: &mut Issues, cx: &mut Context<Issues>) {
    if issues.hub_changes.is_some() || issues.hub.is_none() {
        issues.rescope(cx);
    } else {
        clear_empty_scope(issues);
        issues.cancel_search_fallback();
        issues.clear_list_scope();
        cx.notify();
    }
}

pub(crate) fn saved_project(cx: &App) -> Option<ProjectScope> {
    subspace_framework::dashboard::prefs::get(cx, crate::board::PROJECT_PREF)
        .map(|key| ProjectScope::from_key(&key))
}

/// NETT initiatives hold planning projects, not issue teams: the list keeps
/// to the initiative's projects through its own filter, and any team stays
/// selectable.
fn initiative_by_filter() -> bool {
    #[cfg(test)]
    if let Some(by_filter) = BY_FILTER.with(std::cell::Cell::get) {
        return by_filter;
    }
    subspace_api_client::backend() == subspace_api_client::Backend::Nett
}

#[cfg(test)]
thread_local! {
    static BY_FILTER: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
}

/// Makes initiatives keep the list to their projects by filter, as a NETT
/// build does, or not.
#[cfg(test)]
pub(crate) fn initiatives_by_filter_for_test(by_filter: Option<bool>) {
    BY_FILTER.with(|cell| cell.set(by_filter));
}

/// The initiative a NETT list read keeps to.
pub(crate) fn list_initiative(issues: &Issues) -> Option<String> {
    initiative_by_filter()
        .then(|| issues.initiative_id.clone())
        .flatten()
}

pub(crate) fn scoped_project(issues: &Issues, current: Option<ProjectScope>) -> ProjectScope {
    match &issues.initiative_id {
        Some(id) if !initiative_by_filter() => initiative_project(&issues.projects, id, current),
        _ => crate::model::chosen_project(current, &issues.projects),
    }
}

pub(crate) fn project_in_scope(issues: &Issues, scope: &ProjectScope) -> bool {
    if issues.projects.iter().any(|project| {
        project.key == scope.key() && project.directly_accessible() && project.archived_at.is_none()
    }) {
        return true;
    }
    if issues.not_a_member {
        return false;
    }
    let Some(id) = issues
        .initiative_id
        .as_deref()
        .filter(|_| !initiative_by_filter())
    else {
        return true;
    };
    active_projects(&issues.projects, id).any(|project| project.key == scope.key())
}

/// Whether the scope has no projects to list: someone in no initiative, or
/// an initiative without projects.
pub(crate) fn no_initiative_projects(issues: &Issues) -> bool {
    let has_direct_project = issues
        .projects
        .iter()
        .any(|project| project.directly_accessible() && project.archived_at.is_none());
    !has_direct_project
        && (issues.not_a_member
            || (!initiative_by_filter()
                && issues.initiative_id.is_some()
                && issues.project == ProjectScope::AllProjects))
}

fn active_projects<'a>(
    projects: &'a [Project],
    initiative: &'a str,
) -> impl Iterator<Item = &'a Project> {
    projects.iter().filter(|project| {
        project.archived_at.is_none()
            && (project.initiative_id.as_deref() == Some(initiative)
                || project.directly_accessible())
    })
}

fn initiative_project(
    projects: &[Project],
    initiative: &str,
    current: Option<ProjectScope>,
) -> ProjectScope {
    let mut projects = active_projects(projects, initiative);
    let first = projects.next();
    if let Some(ProjectScope::Project(key)) = current
        && first
            .into_iter()
            .chain(projects)
            .any(|project| project.key == key)
    {
        return ProjectScope::Project(key);
    }
    first.map_or(ProjectScope::AllProjects, |project| {
        ProjectScope::Project(project.key.clone())
    })
}

/// An empty, loaded initiative has no list or Activity query to keep live.
pub(crate) fn clear_empty_scope(issues: &Issues) {
    if issues.is_ready()
        && no_initiative_projects(issues)
        && let Some(hub) = issues.hub.as_ref()
    {
        hub.clear_project_scope();
    }
}
