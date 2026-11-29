//! Account discovery and background loads. Late account results are discarded.
//! A full load reads the repositories one after another and shows each as it
//! arrives, so a slow repository does not hold back the others.

mod fetch;
pub(crate) mod mapping;

use std::time::Instant;

use gpui_kit::{App, AppContext as _, Context};
use subspace_framework::client_github::lifecycle::REFRESH_INTERVAL;
use subspace_framework::core::credentials::GITHUB_ACCOUNT_KEY;
use subspace_framework::dashboard::{Dashboard as _, full_text_service, prefs, refresh};

use crate::{
    Actions,
    fetch::Fetch,
    model::{Record, Snapshot},
    search_cache::{self, Store},
};

pub(crate) struct RepoResult {
    pub(crate) repo: String,
    pub(crate) runs: Result<Vec<Record>, String>,
    pub(crate) deployments: Result<Vec<Record>, String>,
    pub(crate) releases: Result<Vec<Record>, String>,
}

/// The account picked on this board, else the shared GitHub account.
pub(crate) fn saved_account(cx: &App) -> Option<String> {
    prefs::get(cx, "actions.account").or_else(|| prefs::get(cx, GITHUB_ACCOUNT_KEY))
}

impl Actions {
    pub(crate) fn full_load_due(&self, cx: &App) -> bool {
        let interval = refresh::interval(Self::ID, REFRESH_INTERVAL, cx);
        self.last_full_load_started_at
            .is_none_or(|at| at.elapsed() >= interval)
    }

    pub(crate) fn refresh_all(&mut self, cx: &mut Context<Self>) {
        if self.login.is_none() {
            self.discover(cx);
        } else {
            self.load_all(cx);
        }
    }

    fn discover(&mut self, cx: &mut Context<Self>) {
        if !self.fetch.is_idle() || self.repos.is_empty() {
            self.rebuild(cx);
            return;
        }
        let Some(client) = self.client.clone() else {
            return;
        };
        self.last_full_load_started_at = Some(Instant::now());
        let generation = self.generation;
        self.fetch = Fetch::discovering(cx.spawn(async move |this, cx| {
            let result = cx.background_spawn(async move { client.accounts() }).await;
            _ = this.update(cx, |this, cx| {
                if generation != this.generation {
                    return;
                }
                this.fetch.finish();
                match result {
                    Ok(accounts) => {
                        this.login = accounts.pick(saved_account(cx).as_deref());
                        this.accounts = accounts.logins;
                        this.load_repos(this.repos.clone(), cx);
                    }
                    Err(error) => {
                        this.error = Some(error.to_string());
                        this.rebuild(cx);
                    }
                }
            });
        }));
        self.rebuild(cx);
    }

    /// The favourite repositories changed without a restart: a star in the
    /// PRs board or a Settings Save. Shown, the board loads them now.
    pub(crate) fn follow_repos(&mut self, cx: &mut Context<Self>) {
        let repos = subspace_framework::dashboard::repositories::favourites(cx);
        if repos == self.repos {
            return;
        }
        self.repos = repos;
        search_cache::reset(&self.repos);
        self.search_pending = None;
        self.loaded_at = None;
        self.last_full_load_started_at = None;
        self.queued_repos.retain(|repo| self.repos.contains(repo));
        match (self.visible, self.login.is_some()) {
            (true, true) => self.load_all(cx),
            (true, false) => self.discover(cx),
            (false, _) => self.rebuild(cx),
        }
    }

    pub(crate) fn load_all(&mut self, cx: &mut Context<Self>) {
        let started_at = Instant::now();
        if self.load_repos(self.repos.clone(), cx) {
            self.last_full_load_started_at = Some(started_at);
        }
    }

    /// A repository refresh coalesces with a load that already covers it.
    /// Otherwise it waits for the active fetch to finish.
    pub(crate) fn refresh_repo(&mut self, repo: String, cx: &mut Context<Self>) {
        if self.login.is_none() || !self.repos.contains(&repo) || self.fetch.loads_repo(&repo) {
            return;
        }
        self.queued_repos.insert(repo);
        self.load_queued_repos(cx);
    }

    pub(crate) fn load_queued_repos(&mut self, cx: &mut Context<Self>) {
        if self.fetch.is_idle() {
            let repos = self.queued_repos.iter().cloned().collect();
            self.load_repos(repos, cx);
        }
    }

    fn load_repos(&mut self, repos: Vec<String>, cx: &mut Context<Self>) -> bool {
        if !self.fetch.is_idle() || repos.is_empty() {
            return false;
        }
        let (Some(client), Some(login)) = (self.client.clone(), self.login.clone()) else {
            return false;
        };
        self.queued_repos.retain(|repo| !repos.contains(repo));
        let pending = repos.clone();
        let generation = self.generation;
        let cache_turn = search_cache::turn(&self.repos);
        let cache = full_text_service(cx);
        let cache_client = client.clone();
        let cache_login = login.clone();
        let task = cx.spawn(async move |this, cx| {
            let cache = cx
                .background_spawn(async move {
                    Store::bind(cache, &cache_client, &cache_login, cache_turn)
                })
                .await
                .map(std::sync::Arc::new);
            for repo in &repos {
                let repo = repo.clone();
                if let Some(cache) = cache.clone() {
                    let id = repo.clone();
                    if let Some(retained) =
                        cx.background_spawn(async move { cache.read(&id) }).await
                    {
                        _ = this.update(cx, |this, cx| this.restore_repo(generation, retained, cx));
                    }
                }
                let (client, login, cache) = (client.clone(), login.clone(), cache.clone());
                let result = cx
                    .background_spawn(async move {
                        let result = fetch::repository(&client, &login, &repo);
                        if let Some(cache) = cache {
                            cache.publish(&result);
                        }
                        result
                    })
                    .await;
                if this
                    .update(cx, |this, cx| this.apply_repo(generation, result, cx))
                    .is_err()
                {
                    return;
                }
            }
            _ = this.update(cx, |this, cx| {
                this.apply_results(generation, &repos, Vec::new(), cx)
            });
        });
        self.fetch = Fetch::loading(task, &pending);
        self.rebuild(cx);
        true
    }

    fn restore_repo(&mut self, generation: u64, result: RepoResult, cx: &mut Context<Self>) {
        let snapshot = self
            .login
            .as_ref()
            .and_then(|login| self.data.get(&login.to_lowercase()));
        let has_live = snapshot.is_some_and(|snapshot| {
            let prefix = format!("{}: ", result.repo);
            snapshot
                .loaded
                .iter()
                .any(|source| source.starts_with(&prefix))
        });
        if generation == self.generation && self.repos.contains(&result.repo) && !has_live {
            self.merge_results(vec![result]);
            self.rebuild(cx);
            search_cache::reveal(self, cx);
        }
    }

    /// One repository of a running full load arrived: show it now.
    pub(crate) fn apply_repo(
        &mut self,
        generation: u64,
        result: RepoResult,
        cx: &mut Context<Self>,
    ) {
        if generation != self.generation {
            return;
        }
        self.fetch.delivered(&result.repo);
        self.merge_results(vec![result]);
        self.rebuild(cx);
        search_cache::reveal(self, cx);
    }

    /// A repository load ended, with any results not yet applied.
    pub(crate) fn apply_results(
        &mut self,
        generation: u64,
        covered: &[String],
        results: Vec<RepoResult>,
        cx: &mut Context<Self>,
    ) {
        if generation != self.generation {
            return;
        }
        let follow_up = self.fetch.finish();
        if !self.merge_results(results) {
            self.rebuild(cx);
            return;
        }
        self.record_full_refresh(covered);
        self.rebuild(cx);
        if follow_up.is_empty() {
            self.load_queued_repos(cx);
        } else {
            crate::poll::refresh_runs(self, follow_up, cx);
        }
    }

    fn record_full_refresh(&mut self, covered: &[String]) {
        if covered.len() != self.repos.len()
            || !self.repos.iter().all(|repo| covered.contains(repo))
        {
            return;
        }
        if self.error.is_none() {
            self.loaded_at = Some(Instant::now());
            self.backoff.succeeded();
        } else {
            self.backoff.failed();
        }
    }
}

impl Actions {
    /// Merges `results` into the current account's records and restates the
    /// error banner. False when no account is chosen.
    fn merge_results(&mut self, results: Vec<RepoResult>) -> bool {
        let Some(login) = &self.login else {
            return false;
        };
        let snapshot = self.data.entry(login.to_lowercase()).or_default();
        for result in results {
            merge(snapshot, result);
        }
        let errors = snapshot.errors.values().cloned().collect::<Vec<_>>();
        self.error = (!errors.is_empty()).then(|| errors.join("\n"));
        true
    }
}

fn merge(snapshot: &mut Snapshot, result: RepoResult) {
    let RepoResult {
        repo,
        runs,
        deployments,
        releases,
    } = result;
    let outcomes = [
        ("Runs", replace_records(&mut snapshot.runs, &repo, runs)),
        (
            "Deployments",
            replace_records(&mut snapshot.deployments, &repo, deployments),
        ),
        (
            "Releases",
            replace_records(&mut snapshot.releases, &repo, releases),
        ),
    ];
    for (source, outcome) in outcomes {
        record_outcome(snapshot, &format!("{repo}: {source}"), outcome);
    }
}

/// Replaces `repo`'s records with a successful read; a failed read keeps them.
fn replace_records(
    records: &mut Vec<Record>,
    repo: &str,
    result: Result<Vec<Record>, String>,
) -> Result<(), String> {
    let mut fresh = result?;
    records.retain(|row| row.repo != repo);
    records.append(&mut fresh);
    Ok(())
}

/// Notes a source read as `key` (`owner/name: Source`): read, or failed.
fn record_outcome(snapshot: &mut Snapshot, key: &str, outcome: Result<(), String>) {
    match outcome {
        Ok(()) => {
            snapshot.errors.remove(key);
            snapshot.loaded.insert(key.to_owned());
        }
        Err(error) => {
            snapshot
                .errors
                .insert(key.to_owned(), format!("{key}: {error}"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{RepoResult, merge, saved_account};
    use crate::model::Snapshot;
    use gpui_kit::TestAppContext;
    use subspace_framework::core::credentials::GITHUB_ACCOUNT_KEY;
    use subspace_framework::dashboard::prefs;

    #[gpui_kit::test]
    fn saved_account_prefers_the_board_choice_then_the_shared_account(cx: &mut TestAppContext) {
        cx.update(|cx| {
            prefs::init_file(None, cx);
            assert_eq!(saved_account(cx), None);
            prefs::set(cx, GITHUB_ACCOUNT_KEY, "octo-dev");
            assert_eq!(saved_account(cx).as_deref(), Some("octo-dev"));
            prefs::set(cx, "actions.account", "octo-dev_acme");
            assert_eq!(saved_account(cx).as_deref(), Some("octo-dev_acme"));
        });
    }

    #[test]
    fn failed_source_is_named_without_discarding_other_source_errors() {
        let mut snapshot = Snapshot::default();
        merge(
            &mut snapshot,
            RepoResult {
                repo: "a/b".into(),
                runs: Err("denied".into()),
                deployments: Ok(Vec::new()),
                releases: Err("rate limited".into()),
            },
        );
        assert_eq!(snapshot.errors.len(), 2);
        assert_eq!(snapshot.errors["a/b: Runs"], "a/b: Runs: denied");
        assert_eq!(
            snapshot.loaded.iter().collect::<Vec<_>>(),
            ["a/b: Deployments"]
        );
        merge(
            &mut snapshot,
            RepoResult {
                repo: "a/b".into(),
                runs: Ok(Vec::new()),
                deployments: Err("gone".into()),
                releases: Ok(Vec::new()),
            },
        );
        assert_eq!(snapshot.errors.len(), 1, "a later success clears its error");
        assert!(
            snapshot.loaded.contains("a/b: Deployments"),
            "a later failure keeps what was read"
        );
        assert_eq!(snapshot.loaded.len(), 3);
    }
}

#[cfg(test)]
mod stream_tests;
