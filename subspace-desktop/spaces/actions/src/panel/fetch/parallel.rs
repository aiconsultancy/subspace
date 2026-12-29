//! Parallel jobs + optional workflow-definition fetching that returns jobs
//! errors immediately without waiting for a stalled definition request.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};

use subspace_framework::client_github::Client;
use subspace_framework::client_github::actions::{
    ActionsApi as _, Definition, Job, Page, WorkflowDefinition,
};

use crate::model::RunTarget;

/// Maximum concurrent detached workflow-definition reads so repeated failing
/// job loads cannot spawn unbounded background threads if definitions stall.
const MAX_DETACHED_DEFINITIONS: usize = 4;

static IN_FLIGHT_DEFINITIONS: AtomicUsize = AtomicUsize::new(0);

type DefinitionResult<D> = Result<Definition<D>, String>;

pub(super) fn fetch_attempt_and_definition(
    client: &Arc<Client>,
    login: &str,
    target: &RunTarget,
) -> Result<(Page<Job>, DefinitionResult<WorkflowDefinition>), String> {
    let path = target
        .path
        .split('@')
        .next()
        .unwrap_or(&target.path)
        .to_owned();
    let def_client = Arc::clone(client);
    let def_login = login.to_owned();
    let def_repo = target.repo.clone();
    let def_sha = target.sha.clone();
    fetch_jobs_and_definition(
        || {
            client
                .actions_attempt_jobs(login, &target.repo, target.id, target.attempt)
                .map_err(|error| error.to_string())
        },
        move || {
            def_client
                .actions_workflow_definition(&def_login, &def_repo, &def_sha, &path)
                .map_err(|error| error.to_string())
        },
    )
}

pub(super) fn fetch_jobs_and_definition<J, D>(
    fetch_jobs: impl FnOnce() -> Result<J, String>,
    fetch_definition: impl FnOnce() -> DefinitionResult<D> + Send + 'static,
) -> Result<(J, DefinitionResult<D>), String>
where
    D: Send + 'static,
{
    if !reserve_detached_slot() {
        let jobs = fetch_jobs()?;
        return Ok((jobs, fetch_definition()));
    }
    let (tx, rx) = mpsc::sync_channel(1);
    let task = Arc::new(Mutex::new(Some(fetch_definition)));
    if spawn_definition_worker(Arc::clone(&task), tx).is_err() {
        IN_FLIGHT_DEFINITIONS.fetch_sub(1, Ordering::AcqRel);
        let jobs = fetch_jobs()?;
        return Ok((jobs, run_stored_definition(&task)));
    }
    let jobs = fetch_jobs()?;
    let definition = rx.recv().unwrap_or_else(|_| panicked_definition());
    Ok((jobs, definition))
}

fn reserve_detached_slot() -> bool {
    IN_FLIGHT_DEFINITIONS
        .try_update(Ordering::AcqRel, Ordering::Acquire, |active| {
            (active < MAX_DETACHED_DEFINITIONS).then(|| active + 1)
        })
        .is_ok()
}

fn spawn_definition_worker<D, F>(
    task: Arc<Mutex<Option<F>>>,
    tx: mpsc::SyncSender<DefinitionResult<D>>,
) -> std::io::Result<std::thread::JoinHandle<()>>
where
    D: Send + 'static,
    F: FnOnce() -> DefinitionResult<D> + Send + 'static,
{
    std::thread::Builder::new()
        .name("actions-workflow-def".to_owned())
        .spawn(move || {
            let result = run_stored_definition(&task);
            IN_FLIGHT_DEFINITIONS.fetch_sub(1, Ordering::AcqRel);
            let _ = tx.send(result);
        })
}

fn run_stored_definition<D, F>(task: &Mutex<Option<F>>) -> DefinitionResult<D>
where
    F: FnOnce() -> DefinitionResult<D>,
{
    let Some(work) = task.lock().ok().and_then(|mut slot| slot.take()) else {
        return Ok(Definition::Unreadable(
            "Workflow definition unavailable".into(),
        ));
    };
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
        .unwrap_or_else(|_| panicked_definition())
}

fn panicked_definition<D>() -> DefinitionResult<D> {
    Ok(Definition::Unreadable(
        "Workflow definition fetch panicked".into(),
    ))
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Condvar, Mutex, mpsc};
    use std::time::{Duration, Instant};

    use subspace_framework::client_github::actions::Definition;

    use super::fetch_jobs_and_definition;

    #[test]
    fn jobs_error_returns_without_waiting_for_stalled_definition() {
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let worker_gate = Arc::clone(&gate);
        let worker_entered = Arc::clone(&entered);
        let (done_tx, done_rx) = mpsc::channel();
        let started = Instant::now();
        let caller = std::thread::spawn(move || {
            let result: Result<((), Result<Definition<()>, String>), String> =
                fetch_jobs_and_definition(
                    || {
                        let mut guard = worker_entered.0.lock().unwrap();
                        let deadline = Instant::now() + Duration::from_secs(2);
                        while !*guard {
                            let remaining = deadline.saturating_duration_since(Instant::now());
                            if remaining.is_zero() {
                                break;
                            }
                            let (next, _) =
                                worker_entered.1.wait_timeout(guard, remaining).unwrap();
                            guard = next;
                        }
                        Err("jobs failed immediately".to_owned())
                    },
                    move || {
                        if let Ok(mut guard) = entered.0.lock() {
                            *guard = true;
                            entered.1.notify_all();
                        }
                        let mut open = worker_gate.0.lock().unwrap();
                        while !*open {
                            open = worker_gate.1.wait(open).unwrap();
                        }
                        Ok(Definition::Readable(()))
                    },
                );
            let _ = done_tx.send(result);
        });

        let outcome = done_rx.recv_timeout(Duration::from_secs(1));
        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
        let _ = caller.join();

        let result = outcome.expect("jobs failure must not block on a stalled definition request");
        assert_eq!(result.unwrap_err(), "jobs failed immediately");
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
