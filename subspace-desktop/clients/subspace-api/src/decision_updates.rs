//! Live hints for one project's decisions, for a Space that shows a
//! decision. The API's update stream is followed on a background thread and
//! opened again after a drop, with backoff, until the follower is dropped.
//! A hint only says what changed: the decision and its comments are read
//! again through the REST API.

use std::collections::BTreeSet;
use std::convert::Infallible;
use std::time::Instant;

use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

use crate::live::{self, Backoff, LiveError, Record, STABLE};
use crate::{Backend, Client};

pub use crate::live::{DecisionAction, DecisionChanged};

/// What the follower reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecisionUpdate {
    /// A decision in the project changed.
    Changed(DecisionChanged),
    /// The stream is open again after a drop: hints sent meanwhile were
    /// missed, so what is shown should be read again.
    Resumed,
}

/// The hints of one project's decisions while it lives. Dropping it stops
/// the stream.
pub struct DecisionUpdates {
    events: UnboundedReceiver<DecisionUpdate>,
}

impl DecisionUpdates {
    /// The next hint, or none once the stream has stopped for good, such as
    /// when the API refuses it.
    pub async fn next(&mut self) -> Option<DecisionUpdate> {
        self.events.recv().await
    }
}

// qual:allow(coupling, oi) reason: "Following a project's decisions checks the client's backend and live switch, then hands a clone to the stream's thread."
impl Client {
    /// Follows the decisions of `project`, by key or ID. None when this
    /// client has no update stream: another backend, or live updates off.
    pub fn follow_decisions(&self, project: &str) -> Option<DecisionUpdates> {
        if !self.live || self.backend != Backend::Subspace {
            return None;
        }
        let (sender, events) = unbounded_channel();
        let client = self.clone();
        let projects = BTreeSet::from([project.to_owned()]);
        std::thread::Builder::new()
            .name("subspace-decision-updates".into())
            .spawn(move || {
                let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    return;
                };
                runtime.block_on(async {
                    tokio::select! {
                        () = sender.closed() => {}
                        () = follow(&client, &projects, &sender) => {}
                    }
                });
            })
            .ok()?;
        Some(DecisionUpdates { events })
    }
}

/// Opens the stream, forwards its decision hints and opens it again after
/// a drop, until the API refuses it or the account changes.
async fn follow(
    client: &Client,
    projects: &BTreeSet<String>,
    sender: &UnboundedSender<DecisionUpdate>,
) {
    let Ok(http) = live::http_client(client) else {
        return;
    };
    let follower = Follower {
        http: &http,
        client,
        projects,
        sender,
    };
    let mut backoff = Backoff::default();
    let mut opened_before = false;
    loop {
        let mut ready_at = None;
        let Err(error) = follower.session(opened_before, &mut ready_at).await;
        if final_error(error) || client.account_changed() {
            return;
        }
        opened_before |= ready_at.is_some();
        if ready_at.is_some_and(|ready: Instant| ready.elapsed() >= STABLE) {
            backoff.reset();
        }
        tokio::time::sleep(backoff.next(rand::random_range(0.0..=1.0))).await;
    }
}

/// What every connection of one follower shares.
struct Follower<'a> {
    http: &'a live::Http,
    client: &'a Client,
    projects: &'a BTreeSet<String>,
    sender: &'a UnboundedSender<DecisionUpdate>,
}

impl Follower<'_> {
    /// One connection: its decision hints until it drops. After a drop,
    /// `resumed` reports the new connection's ready as [`DecisionUpdate::Resumed`].
    async fn session(
        &self,
        resumed: bool,
        ready_at: &mut Option<Instant>,
    ) -> Result<Infallible, LiveError> {
        let mut stream = live::connect(self.http, self.client, self.projects).await?;
        loop {
            let update = match stream.next().await? {
                Record::Ready if ready_at.is_none() => {
                    *ready_at = Some(Instant::now());
                    resumed.then_some(DecisionUpdate::Resumed)
                }
                Record::DecisionChanged(hint) if ready_at.is_some() => {
                    Some(DecisionUpdate::Changed(hint))
                }
                Record::DecisionChanged(_) => return Err(LiveError::Protocol),
                _ => None,
            };
            if let Some(update) = update
                && self.sender.send(update).is_err()
            {
                return Err(LiveError::Closed);
            }
        }
    }
}

/// Refusals that another attempt would only repeat.
fn final_error(error: LiveError) -> bool {
    matches!(
        error,
        LiveError::Unavailable
            | LiveError::Refused
            | LiveError::ProxyRefused
            | LiveError::NotCarried
            | LiveError::Unauthorized
            | LiveError::Forbidden
    )
}

#[cfg(any(test, feature = "test-support"))]
impl DecisionUpdates {
    /// A follower whose updates the caller sends, for a Space's tests.
    // qual:test_helper
    pub fn fixture() -> (UnboundedSender<DecisionUpdate>, Self) {
        let (sender, events) = unbounded_channel();
        (sender, Self { events })
    }
}
