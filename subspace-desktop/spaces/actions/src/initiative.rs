//! The shared initiative choice supplies repositories to the Actions Space.

use gpui_kit::{App, Context};
use subspace_api_client::initiatives::repositories::{self, Picker};

use subspace_framework::dashboard::menu::MenuAnchors;

use crate::{Actions, fetch::Fetch, search_cache};

pub(crate) fn attach(cx: &mut Context<Actions>) -> Picker {
    Picker::new("actions-initiative-button", follow_repos, cx)
}

pub(crate) fn repos(picker: &Picker, cx: &App) -> Vec<String> {
    let favourites = subspace_framework::dashboard::repositories::favourites(cx);
    repositories::ordered(picker.names(cx), &favourites)
}

pub(crate) fn controls(board: &Actions) -> (&Picker, &MenuAnchors) {
    (&board.initiative, &board.menu_anchors)
}

/// Settings or the initiative changed. Keep results for the repositories
/// still in scope, and load the new ones when the Space is visible.
pub(crate) fn follow_repos(board: &mut Actions, cx: &mut Context<Actions>) {
    let repos = repos(&board.initiative, cx);
    if repos == board.repos {
        cx.notify();
        return;
    }
    let same_repos =
        repos.len() == board.repos.len() && repos.iter().all(|repo| board.repos.contains(repo));
    board.repos = repos;
    if same_repos {
        board.rebuild(cx);
        return;
    }
    board.fetch = Fetch::default();
    prune_repositories(board);
    search_cache::reset(&board.repos);
    board.search_pending = None;
    board.loaded_at = None;
    board.last_full_load_started_at = None;
    board.queued_repos.retain(|repo| board.repos.contains(repo));
    if board.visible && !board.repos.is_empty() {
        board.refresh_all(cx);
    } else {
        board.rebuild(cx);
    }
}

pub(crate) fn prune_repositories(board: &mut Actions) {
    let repos = &board.repos;
    for snapshot in board.data.values_mut() {
        snapshot.runs.retain(|row| repos.contains(&row.repo));
        snapshot.deployments.retain(|row| repos.contains(&row.repo));
        snapshot.releases.retain(|row| repos.contains(&row.repo));
        let in_scope = |source: &str| {
            source
                .split_once(": ")
                .is_some_and(|(repo, _)| repos.iter().any(|name| name == repo))
        };
        snapshot.errors.retain(|source, _| in_scope(source));
        snapshot.loaded.retain(|source| in_scope(source));
    }
    if let Some(snapshot) = board.snapshot() {
        board.error = (!snapshot.errors.is_empty()).then(|| {
            snapshot
                .errors
                .values()
                .cloned()
                .collect::<Vec<_>>()
                .join("\n")
        });
    }
}
