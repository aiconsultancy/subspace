//! The issue stream runs on a background thread. The fallback poll is
//! independent, so a slow connection cannot hold up updates to the open issue.
mod catalogue;
mod flight;
mod following;
mod hints;
mod nett_stream;
mod pace;
mod session;

use catalogue::Reason;
pub(super) use catalogue::{ProjectRefresh, read_ended};
pub(super) use flight::{LiveReads, ReadKey};
pub(super) use hints::{reread_issue, reread_list};
pub(super) use session::Hints;

use super::{ReadPriority, Shared, lock, worker::Task};
use crate::live::{self, LiveError};
use pace::{Backoff, POLL};
use session::Session;
use std::{
    collections::BTreeSet,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};

/// How the board hears about changes made elsewhere.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum LiveStatus {
    /// Waiting for authentication or for the scoped stream to be ready.
    #[default]
    Connecting,
    /// Hints arrive from the issue stream.
    Live,
    /// The connection dropped; trying again with backoff
    /// while the open issue is read every 30 s.
    Reconnecting,
    /// The stream is unavailable; the open issue is read every 30 s.
    Polling,
    /// NETT, which updates only over its stream: the stream is not open, so
    /// changes made elsewhere show after a reload.
    Off,
}

/// How often the workers check for a stop, a scope change or a due read.
const SLICE: Duration = Duration::from_millis(100);
/// Let rapid view changes settle before opening another stream.
const SCOPE_SETTLE: Duration = Duration::from_millis(200);

pub(super) fn start(shared: &Arc<Shared>) {
    if !shared.client.live {
        return;
    }
    let weak = Arc::downgrade(shared);
    let _ = std::thread::Builder::new()
        .name("subspace-live".into())
        .spawn(move || start_stream(&weak));
    // NETT updates only over its stream; Subspace API's open issue is also
    // read on a timer while its stream is down.
    if shared.client.service() == crate::Backend::Subspace {
        let weak = Arc::downgrade(shared);
        let _ = std::thread::Builder::new()
            .name("subspace-live-poll".into())
            .spawn(move || poll(&weak));
    }
}

fn start_stream(weak: &Weak<Shared>) {
    let Some(client) = weak.upgrade().map(|shared| shared.client.clone()) else {
        return;
    };
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        set_status(weak, LiveStatus::Polling, None);
        return;
    };
    runtime.block_on(run(weak, &client));
}

async fn run(weak: &Weak<Shared>, client: &crate::Client) {
    let Ok(http) = live::http_client(client) else {
        set_status(weak, LiveStatus::Polling, None);
        return;
    };
    if client.service() == crate::Backend::Nett {
        nett_stream::run(weak, client, &http).await;
    } else {
        run_subspace(weak, client, &http).await;
    }
}

async fn run_subspace(weak: &Weak<Shared>, client: &crate::Client, http: &crate::live::Http) {
    let mut backoff = Backoff::default();
    let mut session = Session::new(super::ScopeGeneration::default());
    while let Some(scope) = settled_scope(weak).await {
        let own = scope.projects.is_empty();
        // What is known of another account or access says nothing of this one,
        // even if the access was taken and given back.
        if session.generation != scope.generation {
            session = Session::new(scope.generation);
        }
        let result = tokio::select! {
            biased;
            () = wait_for_scope_change(weak, &scope) => {
                backoff.reset();
                if !set_status(weak, LiveStatus::Connecting, None) {
                    return;
                }
                continue;
            }
            result = session.run(weak, http, client, &scope.projects) => result,
        };
        let Err(error) = result else {
            return;
        };
        if session.stable() {
            backoff.reset();
        }
        if !set_status(weak, retry_status(error), Some(scope.generation))
            || matches!(error, LiveError::ProxyRefused | LiveError::NotCarried)
        {
            return;
        }
        let missing = error == LiveError::Unavailable;
        if missing && !own {
            catalogue::request(weak, scope.generation, Reason::Missing);
        }
        let delay = if own && missing {
            live::ASK_AGAIN
        } else {
            backoff.next(rand::random_range(0.0..=1.0))
        };
        tokio::select! {
            () = wait_for_scope_change(weak, &scope) => {
                backoff.reset();
                if !set_status(weak, LiveStatus::Connecting, None) {
                    return;
                }
            }
            () = tokio::time::sleep(delay) => {}
        }
    }
}

fn retry_status(error: LiveError) -> LiveStatus {
    match error {
        LiveError::Unavailable
        | LiveError::Refused
        | LiveError::ProxyRefused
        | LiveError::NotCarried => LiveStatus::Polling,
        _ => LiveStatus::Reconnecting,
    }
}

#[derive(PartialEq, Eq)]
struct StreamScope {
    generation: super::ScopeGeneration,
    projects: BTreeSet<String>,
    /// Whether the person's own stream can tell of access changes meanwhile.
    own: bool,
}

/// An empty project set means the current account has no view to follow.
fn scope(weak: &Weak<Shared>) -> Option<StreamScope> {
    let shared = weak.upgrade()?;
    let state = lock(&shared.state);
    if !state.is_running() {
        return None;
    }
    let projects = state
        .snapshot
        .me
        .as_ref()
        .map_or_else(BTreeSet::new, |_| following::wanted(&state));
    Some(StreamScope {
        generation: state.snapshot.generation,
        projects: following::bounded(projects, &state),
        own: shared.client.service() == crate::Backend::Subspace && state.snapshot.me.is_some(),
    })
}

async fn settled_scope(weak: &Weak<Shared>) -> Option<StreamScope> {
    loop {
        let before = scope(weak)?;
        tokio::time::sleep(SCOPE_SETTLE).await;
        if (before.own || !before.projects.is_empty()) && scope(weak)? == before {
            return Some(before);
        }
    }
}

async fn wait_for_scope_change(weak: &Weak<Shared>, subscribed: &StreamScope) {
    while scope(weak).as_ref() == Some(subscribed) {
        tokio::time::sleep(SLICE).await;
    }
}

/// Sets the current account's status; false once the hub stopped or dropped.
fn set_status(
    weak: &Weak<Shared>,
    status: LiveStatus,
    generation: Option<super::ScopeGeneration>,
) -> bool {
    let Some(shared) = weak.upgrade() else {
        return false;
    };
    let mut state = lock(&shared.state);
    if !state.is_running() {
        return false;
    }
    if generation.is_some_and(|generation| !state.current(generation)) {
        return true;
    }
    if state.snapshot.live != status {
        state.snapshot.live = status;
        state.changed();
    }
    true
}

/// Reads the open issue every `POLL` until a stream tells of it, independent
/// of connection setup, readiness and backoff. Whether it is or not, reads the
/// access again once it could not be read.
fn poll(weak: &Weak<Shared>) {
    let mut polled = Instant::now();
    loop {
        let Some(shared) = weak.upgrade() else {
            return;
        };
        let mut state = lock(&shared.state);
        if !state.is_running() {
            return;
        }
        let generation = state.snapshot.generation;
        let retry = state.project_refresh.retry_due(Instant::now());
        let mut reread = retry.then_some(Reason::Failed);
        if state.live_reads.told(state.snapshot.live) {
            polled = Instant::now();
        } else if polled.elapsed() >= POLL {
            polled = Instant::now();
            if !shared.retry_catalogue(&mut state) {
                hints::reread_issue(&shared, &mut state);
                reread = Some(Reason::Clock);
            }
        }
        drop(state);
        drop(shared);
        if let Some(reason) = reread {
            catalogue::request(weak, generation, reason);
        }
        std::thread::sleep(SLICE);
    }
}

/// Reads the access as when a stream opens.
#[cfg(any(test, feature = "test-support"))]
// qual:test_helper
pub(super) fn recheck_access(shared: &Arc<Shared>) {
    let generation = lock(&shared.state).snapshot.generation;
    catalogue::request(&Arc::downgrade(shared), generation, Reason::Opened);
}

/// Re-reads are queued as visible reads; they share the reader pacing.
fn enqueue(shared: &Shared, state: &mut super::State, task: Task) {
    shared.enqueue(state, task, ReadPriority::Visible);
}
