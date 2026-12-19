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

/// Runs fallible `work` over `items` with at most `limit` concurrent workers,
/// atomically stopping new reservations once any item returns `Err` and
/// preserving input order.
pub(crate) fn try_map_bounded<T, R, E, F>(items: &[T], limit: usize, work: F) -> Result<Vec<R>, E>
where
    T: Sync,
    R: Send,
    E: Send,
    F: Fn(&T) -> Result<R, E> + Sync,
{
    if items.len() <= 1 || limit <= 1 {
        return items.iter().map(work).collect();
    }
    let workers = items.len().min(limit);
    let next = AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<Result<R, E>>>> =
        (0..items.len()).map(|_| Mutex::new(None)).collect();
    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| run_try_worker(items, &next, &slots, &work));
        }
    });
    slots
        .into_iter()
        .filter_map(|slot| slot.into_inner().ok().flatten())
        .collect()
}

fn run_try_worker<T, R, E, F>(
    items: &[T],
    next: &AtomicUsize,
    slots: &[Mutex<Option<Result<R, E>>>],
    work: &F,
) where
    F: Fn(&T) -> Result<R, E>,
{
    while let Ok(index) = next.try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
        (current < items.len()).then(|| current + 1)
    }) {
        let result = work(&items[index]);
        if result.is_err() {
            next.store(usize::MAX, Ordering::Release);
        }
        if let Ok(mut guard) = slots[index].lock() {
            *guard = Some(result);
        }
    }
}

pub(super) fn repository(client: &Client, login: &str, repo: &str) -> RepoResult {
    // Keep releases before tags so a newly published release is never paired
    // with an earlier tag snapshot, while running independent reads in parallel.
    let (runs, environments, (releases_page, tags_page)) = std::thread::scope(|scope| {
        let environments = scope.spawn(|| client.actions_environments(login, repo));
        let releases_and_tags = scope.spawn(|| {
            let releases_page = client
                .actions_releases(login, repo)
                .map_err(|error| error.to_string());
            let tags_page = client
                .actions_tags(login, repo)
                .map_err(|error| error.to_string());
            (releases_page, tags_page)
        });
        let runs = client.actions_runs(login, repo, &RunFilters::default());
        let releases_and_tags = releases_and_tags.join().unwrap_or_else(|_| {
            (
                Err("Failed to join releases fetch".into()),
                Err("Failed to join tags fetch".into()),
            )
        });
        (
            runs,
            join_fetch(environments, "environments"),
            releases_and_tags,
        )
    });
    let known = runs
        .as_ref()
        .map(|page| page.items.as_slice())
        .unwrap_or_default();
    let deployments = deployments(client, login, repo, environments, known);
    let releases = map_releases(repo, releases_page, tags_page, known);
    let runs = map_runs(repo, runs);
    RepoResult {
        repo: repo.into(),
        runs,
        deployments,
        releases,
    }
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
    let fetched = try_map_bounded(&environments.items, MAX_CONCURRENT_REQUESTS, |env| {
        client
            .actions_latest_deployment(login, repo, &env.name)
            .map_err(|error| error.to_string())
    })?;
    let mut records = Vec::with_capacity(environments.items.len());
    for (environment, deployment) in environments.items.iter().zip(fetched) {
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
    let active_runs: Vec<&WorkflowRun> = runs.iter().filter(|run| active(&run.status)).collect();
    let fetched = try_map_bounded(&active_runs, MAX_CONCURRENT_REQUESTS, |run| {
        client
            .actions_pending_deployments(login, repo, run.id)
            .map_err(|error| error.to_string())
    })?;
    let mut records = Vec::new();
    for (run, pending) in active_runs.into_iter().zip(fetched) {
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
    releases: Result<Page<Release>, String>,
    tags: Result<Page<TagRef>, String>,
    runs: &[WorkflowRun],
) -> Result<Vec<Record>, String> {
    let releases = releases?;
    let tags = tags?;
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
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use super::{map_bounded, run_try_worker, try_map_bounded};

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

    #[test]
    fn try_map_bounded_stops_scheduling_new_work_after_error() {
        let items: Vec<usize> = (0..20).collect();
        let next = AtomicUsize::new(0);
        let started = AtomicUsize::new(0);
        let gate = std::sync::Barrier::new(2);
        let slots: Vec<Mutex<Option<Result<usize, &str>>>> =
            (0..items.len()).map(|_| Mutex::new(None)).collect();
        let work = |&item: &usize| -> Result<usize, &str> {
            started.fetch_add(1, Ordering::SeqCst);
            if item <= 1 {
                gate.wait();
                if item == 0 {
                    return Err("boom");
                }
                // Wait deterministically until worker 0 records the atomic stop
                // sentinel before returning so worker 1 attempts its next claim
                // strictly after the stop is published.
                let deadline = std::time::Instant::now() + Duration::from_secs(2);
                while next.load(Ordering::Acquire) != usize::MAX {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "worker 0 must publish usize::MAX stop sentinel"
                    );
                    std::thread::yield_now();
                }
            }
            Ok(item)
        };
        std::thread::scope(|scope| {
            for _ in 0..2 {
                scope.spawn(|| run_try_worker(&items, &next, &slots, &work));
            }
        });
        let result: Result<Vec<usize>, &str> = slots
            .into_iter()
            .filter_map(|slot| slot.into_inner().ok().flatten())
            .collect();
        assert_eq!(result, Err("boom"));
        assert_eq!(
            started.load(Ordering::SeqCst),
            2,
            "once item 0 publishes the stop sentinel, no worker may claim item 2 or later"
        );
        // Also verify try_map_bounded itself stops cleanly on error.
        let single_started = AtomicUsize::new(0);
        let single: Result<Vec<usize>, &str> = try_map_bounded(&items, 1, |&item| {
            single_started.fetch_add(1, Ordering::SeqCst);
            if item == 0 { Err("stop") } else { Ok(item) }
        });
        assert_eq!(single, Err("stop"));
        assert_eq!(single_started.load(Ordering::SeqCst), 1);
    }
}
