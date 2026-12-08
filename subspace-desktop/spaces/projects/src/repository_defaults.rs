//! Suggest API-linked repositories on the first install with no saved favourites.

use std::{path::Path, time::Duration};

use gpui_kit::{App, AppContext as _, Global, Task};
use subspace_api_client::{Backend, Client, signed_in_generation};
use subspace_framework::{
    core::settings::SettingsFile,
    dashboard::{repositories, services},
};

const RETRY_DELAY: Duration = Duration::from_secs(30);

#[derive(Default)]
struct Defaults(Option<Task<()>>);
impl Global for Defaults {}

pub(super) fn start(cx: &mut App) {
    if subspace_api_client::backend() != Backend::Subspace
        || cx.default_global::<Defaults>().0.is_some()
    {
        return;
    }
    let Some(file) = services(cx).map(|service| service.config_file.clone()) else {
        return;
    };
    let task = cx.spawn(async move |cx| {
        loop {
            let path = file.clone();
            let account = signed_in_generation();
            match cx.background_spawn(async move { propose(&path) }).await {
                Outcome::Save(candidate) => {
                    if cx.update(|cx| save(*candidate, account, cx)) {
                        return;
                    }
                }
                Outcome::Finished => return,
                Outcome::Retry => {}
            }
            cx.background_executor().timer(RETRY_DELAY).await;
        }
    });
    cx.default_global::<Defaults>().0 = Some(task);
}

pub(super) fn stop(cx: &mut App) {
    cx.default_global::<Defaults>().0 = None;
}

enum Outcome {
    Save(Box<Candidate>),
    Finished,
    Retry,
}

struct Candidate {
    settings: SettingsFile,
    client: Client,
    repos: Vec<String>,
}

fn propose(file: &Path) -> Outcome {
    let Ok(settings) = SettingsFile::open(file) else {
        return Outcome::Finished;
    };
    if settings.has_saved_repos() {
        return Outcome::Finished;
    }
    let Ok(client) = Client::new() else {
        return Outcome::Retry;
    };
    let Ok(repos) = client.project_repository_defaults() else {
        return Outcome::Retry;
    };
    Outcome::Save(Box::new(Candidate {
        settings,
        client,
        repos,
    }))
}

fn save(mut candidate: Candidate, account: Option<u64>, cx: &mut App) -> bool {
    // Account switches start on the app thread. Check the lease and commit
    // the already loaded settings in the same update as publishing the list.
    if signed_in_generation() != account || !candidate.client.account_ready(cx) {
        return false;
    }
    if candidate.repos.is_empty() {
        return true;
    }
    if candidate.settings.update_repos(&candidate.repos).is_err() {
        return false;
    }
    repositories::apply(candidate.settings.values().repos.clone(), cx);
    true
}
