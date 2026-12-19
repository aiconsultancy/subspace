//! Blocking read composition. Called only by background tasks.
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use subspace_framework::client_github::actions::ActionsApi as _;

use subspace_framework::client_github::{
    Client,
    actions::{Environment, Page, Release, RunFilters, TagRef, WorkflowRun},
};

use super::{RepoResult, mapping};
use crate::model::{Record, active};

/// Upper bound on concurrent HTTP reads within a single repository or poll batch.
pub(crate) const MAX_CONCURRENT_REQUESTS: usize = 4;

/// Runs `work` over `items` with at most `limit` concurrent worker threads,
/// preserving the input order of results.
pub(crate) fn map_bounded<T, R, F>(items: &[T], limit: usize, work: F) -> Vec<R>
where
    T: Sync,
    R: Send,
    F: Fn(&T) -> R + Sync,
{
    if items.len() <= 1 || limit <= 1 {
        return items.iter().map(work).collect();
    }
    let workers = items.len().min(limit);
    let next = AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<R>>> = (0..items.len()).map(|_| Mutex::new(None)).collect();
    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                loop {
                    let index = next.fetch_add(1, Ordering::Relaxed);
                    if index >= items.len() {
                        break;
                    }
                    let result = work(&items[index]);
                    if let Ok(mut guard) = slots[index].lock() {
                        *guard = Some(result);
                    }
                }
            });
        }
    });
    slots
        .into_iter()
        .filter_map(|slot| slot.into_inner().ok().flatten())
        .collect()
}

pub(super) fn repository(client: &Client, login: &str, repo: &str) -> RepoResult {
    // Keep releases before tags so a newly published release is never paired
    // with an earlier tag snapshot, while running independent reads in parallel
    // and skipping tags if the releases read fails.
    let (runs, environments, releases_and_tags) = std::thread::scope(|scope| {
        let environments = scope.spawn(|| client.actions_environments(login, repo));
        let releases_and_tags = scope.spawn(|| fetch_releases_and_tags(client, login, repo));
        let runs = client.actions_runs(login, repo, &RunFilters::default());
        (
            runs,
            join_fetch(environments, "environments"),
            join_fetch(releases_and_tags, "releases"),
        )
    });
    let known = runs
        .as_ref()
        .map(|page| page.items.as_slice())
        .unwrap_or_default();
    let deployments = deployments(client, login, repo, environments, known);
    let releases = map_releases(repo, releases_and_tags, known);
    let runs = map_runs(repo, runs);
    RepoResult {
        repo: repo.into(),
        runs,
        deployments,
        releases,
    }
}

fn fetch_releases_and_tags(
    client: &Client,
    login: &str,
    repo: &str,
) -> Result<(Page<Release>, Page<TagRef>), String> {
    let releases = client
        .actions_releases(login, repo)
        .map_err(|error| error.to_string())?;
    let tags = client
        .actions_tags(login, repo)
        .map_err(|error| error.to_string())?;
    Ok((releases, tags))
}

fn join_fetch<T, E: std::fmt::Display>(
    handle: std::thread::ScopedJoinHandle<'_, Result<T, E>>,
    label: &str,
) -> Result<T, String> {
    match handle.join() {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => Err(error.to_string()),
        Err(_) => Err(format!("Failed to join {label} fetch")),
    }
}

fn map_runs<E: std::fmt::Display>(
    repo: &str,
    runs: Result<Page<WorkflowRun>, E>,
) -> Result<Vec<Record>, String> {
    runs.map(|page| {
        let mut rows = page
            .items
            .iter()
            .map(|run| mapping::run(repo, run))
            .collect::<Vec<_>>();
        if page.truncated {
            rows.push(mapping::notice(
                repo,
                mapping::RUNS_TRUNCATED,
                "Run history is truncated to the client page limit",
            ));
        }
        rows
    })
    .map_err(|error| error.to_string())
}

fn deployments(
    client: &Client,
    login: &str,
    repo: &str,
    environments: Result<Page<Environment>, String>,
    runs: &[WorkflowRun],
) -> Result<Vec<Record>, String> {
    let environments = environments?;
    let mut records = Vec::with_capacity(environments.items.len());
    for environment in &environments.items {
        let deployment = client
            .actions_latest_deployment(login, repo, &environment.name)
            .map_err(|error| error.to_string())?;
        records.push(mapping::environment(repo, environment, deployment.as_ref()));
    }
    if records.is_empty() {
        records.push(mapping::notice(repo, "no-environments", "No environments"));
    }
    if environments.truncated {
        records.push(mapping::notice(
            repo,
            "environments-truncated",
            "Environment list is truncated",
        ));
    }
    records.extend(approvals(client, login, repo, runs)?);
    Ok(records)
}

pub(super) fn approvals(
    client: &Client,
    login: &str,
    repo: &str,
    runs: &[WorkflowRun],
) -> Result<Vec<Record>, String> {
    let mut records = Vec::new();
    for run in runs.iter().filter(|run| active(&run.status)) {
        let pending = client
            .actions_pending_deployments(login, repo, run.id)
            .map_err(|error| error.to_string())?;
        records.extend(
            pending
                .iter()
                .map(|pending| mapping::approval(repo, run, pending)),
        );
    }
    Ok(records)
}

fn map_releases(
    repo: &str,
    releases_and_tags: Result<(Page<Release>, Page<TagRef>), String>,
    runs: &[WorkflowRun],
) -> Result<Vec<Record>, String> {
    let (releases, tags) = releases_and_tags?;
    let mut records = releases
        .items
        .iter()
        .map(|release| {
            let sha = tags
                .items
                .iter()
                .find(|tag| tag.name == release.tag_name)
                .map(|tag| &tag.commit.sha);
            let completed = runs
                .iter()
                .any(|run| run.status == "completed" && Some(&run.head_sha) == sha);
            mapping::release(repo, release, completed)
        })
        .collect::<Vec<_>>();
    for tag in tags.items.iter().filter(|tag| {
        !releases
            .items
            .iter()
            .any(|release| release.tag_name == tag.name)
    }) {
        records.push(mapping::notice(
            repo,
            &format!("tag-{}", tag.name),
            &format!("{} · tag without release", tag.name),
        ));
    }
    if releases.truncated || tags.truncated {
        records.push(mapping::notice(
            repo,
            "releases-truncated",
            "Release/tag history is truncated to one page",
        ));
    }
    Ok(records)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use subspace_framework::client_github::Client;
    use subspace_framework::client_test_support::{Mock, Request};

    use super::{map_bounded, repository};

    #[test]
    fn repository_skips_tags_fetch_when_releases_fail() {
        let mock = Mock::new(|request: &Request| {
            if request.path.contains("/releases") {
                return (500, r#"{"message":"releases unavailable"}"#.into());
            }
            if request.path.contains("/actions/runs") {
                return (200, r#"{"workflow_runs":[]}"#.into());
            }
            if request.path.contains("/environments") {
                return (200, r#"{"environments":[]}"#.into());
            }
            (200, "[]".into())
        });
        let mut config = subspace_framework::core::config::Config::default();
        config.github.token = Some(subspace_framework::core::Secret::new(
            "test-only-nonworking",
        ));
        let credentials = subspace_framework::agent_tools::test_support::credentials(&config);
        let client = Client::new(credentials).with_api_url(mock.base_url());

        let result = repository(&client, "ann", "ann/app");
        assert!(result.runs.is_ok());
        assert!(result.deployments.is_ok());
        assert!(result.releases.is_err());
        let paths: Vec<String> = mock.requests().into_iter().map(|req| req.path).collect();
        assert!(paths.iter().any(|path| path.contains("/releases")));
        assert!(
            !paths.iter().any(|path| path.contains("/tags")),
            "tags must not be fetched when releases already failed; saw {paths:?}"
        );
    }

    #[test]
    fn map_bounded_preserves_order_and_respects_concurrency_limit() {
        let items: Vec<usize> = (0..12).collect();
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);

        let results = map_bounded(&items, 3, |&item| {
            let current = active.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(current, Ordering::SeqCst);
            // Reverse sleep so later items finish earlier than earlier items.
            let delay_ms = (12 - item) as u64;
            std::thread::sleep(Duration::from_millis(delay_ms));
            active.fetch_sub(1, Ordering::SeqCst);
            item * 10
        });

        assert_eq!(
            results,
            items.iter().map(|&item| item * 10).collect::<Vec<_>>()
        );
        assert!(peak.load(Ordering::SeqCst) <= 3);
        assert!(peak.load(Ordering::SeqCst) >= 2);
    }

    #[test]
    fn map_bounded_handles_empty_and_single_item_slices() {
        let empty: Vec<usize> = Vec::new();
        assert!(map_bounded(&empty, 4, |&item| item).is_empty());
        assert_eq!(map_bounded(&[42], 4, |&item| item + 1), vec![43]);
    }
}
