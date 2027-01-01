//! A cancellable follower for a Space, sharing the stream's reconnection rules.

use std::{collections::BTreeSet, convert::Infallible, time::Instant};

use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

use super::{Backoff, Http, LiveError, Position, Record, STABLE, connect, http_client};
use crate::Client;

/// What a follower hears of its stream.
pub(crate) enum News {
    /// The stream is open, `again` after a drop, and announces `badges`. What
    /// changed before was not told.
    Open {
        again: bool,
        badges: bool,
    },
    /// The stream is open again, and nothing was missed.
    Resumed,
    Hint(Record),
    /// The stream dropped. It is opened again after a pause.
    Lost,
}

/// Live hints delivered by a background stream. Dropping it stops the stream.
pub struct Updates<T> {
    events: UnboundedReceiver<T>,
}

impl<T> Updates<T> {
    /// Waits for the next hint, or returns none once the stream has stopped.
    pub async fn next(&mut self) -> Option<T> {
        self.events.recv().await
    }

    /// A follower whose updates the caller sends, for a Space's tests.
    #[cfg(any(test, feature = "test-support"))]
    // qual:test_helper
    pub fn fixture() -> (UnboundedSender<T>, Self) {
        let (sender, events) = unbounded_channel();
        (sender, Self { events })
    }
}

pub(crate) fn follow_updates<T: Send + 'static>(
    client: &Client,
    projects: BTreeSet<String>,
    update: fn(News) -> Option<T>,
) -> Option<Updates<T>> {
    let (sender, events) = unbounded_channel();
    let client = client.clone();
    std::thread::Builder::new()
        .name("subspace-space-updates".into())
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
                    () = follow(&client, &projects, &sender, update) => {}
                }
            });
        })
        .ok()?;
    Some(Updates { events })
}

async fn follow<T>(
    client: &Client,
    projects: &BTreeSet<String>,
    sender: &UnboundedSender<T>,
    update: fn(News) -> Option<T>,
) {
    let Ok(http) = http_client(client) else {
        return;
    };
    let follower = Follower {
        http: &http,
        client,
        projects,
        sender,
        update,
    };
    let mut backoff = Backoff::default();
    let mut opened_before = false;
    let mut position = Position::default();
    loop {
        let mut ready_at = None;
        let session = follower.session(opened_before, &mut position, &mut ready_at);
        let Err(error) = session.await;
        if final_error(error, projects.is_empty())
            || client.account_changed()
            || ready_at.is_some() && follower.forward(News::Lost).is_err()
        {
            return;
        }
        opened_before |= ready_at.is_some();
        if ready_at.is_some_and(|ready: Instant| ready.elapsed() >= STABLE) {
            backoff.reset();
        }
        let delay = backoff.next(rand::random_range(0.0..=1.0));
        tokio::time::sleep(delay.max(error.server_wait())).await;
    }
}

struct Follower<'a, T> {
    http: &'a Http,
    client: &'a Client,
    projects: &'a BTreeSet<String>,
    sender: &'a UnboundedSender<T>,
    update: fn(News) -> Option<T>,
}

impl<T> Follower<'_, T> {
    async fn session(
        &self,
        again: bool,
        position: &mut Position,
        ready_at: &mut Option<Instant>,
    ) -> Result<Infallible, LiveError> {
        let (projects, after) = (self.projects, position.after(self.projects));
        let own = projects.is_empty();
        let mut stream = connect(self.http, self.client, projects, own, after).await?;
        let badges = stream.ready().await?;
        *ready_at = Some(Instant::now());
        let open = News::Open { again, badges };
        let all = position.open(projects, &stream);
        self.forward(if all { open } else { News::Resumed })?;
        loop {
            self.forward(News::Hint(stream.next().await?))?;
            position.advance(&stream);
        }
    }

    fn forward(&self, news: News) -> Result<(), LiveError> {
        if self.client.account_changed() {
            return Err(LiveError::Unauthorized);
        }
        if let Some(update) = (self.update)(news) {
            self.sender.send(update).map_err(|_| LiveError::Closed)?;
        }
        Ok(())
    }
}

/// Whether the follower ends. The person's `own` stream is refused only until
/// the sign-in is renewed, which the next try finds out.
fn final_error(error: LiveError, own: bool) -> bool {
    matches!(
        error,
        LiveError::Unavailable
            | LiveError::ProxyRefused
            | LiveError::NotCarried
            | LiveError::Unauthorized
            | LiveError::Forbidden
    ) || error == LiveError::Refused && !own
}
