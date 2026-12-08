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
            let account = signed_in_generation();
            let path = file.clone();
            let outcome = cx
                .background_spawn(async move { populate(&path, account) })
                .await;
            match outcome {
                Outcome::Saved(repos) => {
                    if signed_in_generation() == account {
                        cx.update(|cx| repositories::apply(repos, cx));
                    }
                    return;
                }
                Outcome::Finished => return,
                Outcome::Retry => cx.background_executor().timer(RETRY_DELAY).await,
            }
        }
    });
    cx.default_global::<Defaults>().0 = Some(task);
}

pub(super) fn stop(cx: &mut App) {
    cx.default_global::<Defaults>().0 = None;
}

enum Outcome {
    Saved(Vec<String>),
    Finished,
    Retry,
}

fn populate(file: &Path, account: Option<u64>) -> Outcome {
    let Ok(mut settings) = SettingsFile::open(file) else {
        return Outcome::Finished;
    };
    if settings.has_saved_repos() {
        return Outcome::Finished;
    }
    let Ok(repos) = Client::new().and_then(|client| client.project_repository_defaults()) else {
        return Outcome::Retry;
    };
    if signed_in_generation() != account {
        return Outcome::Retry;
    }
    if repos.is_empty() {
        return Outcome::Finished;
    }
    if settings.update_repos(&repos).is_err() {
        return Outcome::Retry;
    }
    Outcome::Saved(settings.values().repos.clone())
}
