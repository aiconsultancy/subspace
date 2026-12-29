//! Following fleets: one feed per followed fleet, shared by every handle,
//! started when a token is saved for the fleet's address and stopped when
//! the last handle goes or the token or address changes.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use gpui_kit::Context;

use super::FleetApi;
use crate::FleetClient;
use crate::feed::{Feed, Link};

/// How often followed fleets are checked for news.
pub(super) const TICK: Duration = Duration::from_millis(250);

/// Keeps a fleet followed while held. Dropping the last handle for a fleet
/// lets its stream close.
#[derive(Clone)]
pub struct FleetFollow {
    fleet: String,
    _holder: Arc<()>,
}

impl FleetFollow {
    pub fn fleet(&self) -> &str {
        &self.fleet
    }
}

#[derive(Default)]
pub(super) struct Interest {
    /// Each fleet a handle follows, with the holder every handle clones.
    pub(super) fleets: BTreeMap<String, Arc<()>>,
    /// Each officer whose turn activity a handle watches, by fleet and
    /// registration ID, with the holder every handle clones.
    pub(super) officers: BTreeMap<(String, String), Arc<()>>,
}

pub(super) struct Followed {
    pub(super) feed: Feed,
    /// The client the feed was started with: a new token or address
    /// starts a new feed.
    client: FleetClient,
    revision: u64,
    /// The feed's link as of the last check, so the service shows only a
    /// change it has told its observers about, never one the feed's
    /// thread made since.
    pub(super) link: Link,
}

impl Followed {
    fn start(client: FleetClient) -> Self {
        Self {
            client: client.clone(),
            feed: Feed::start(client),
            revision: u64::MAX,
            link: Link::Connecting,
        }
    }

    fn keep_for(&mut self, client: &FleetClient) -> bool {
        if client.address() == self.client.address() && client.token() == self.client.token() {
            return true;
        }
        if !self.client.same_session_scope(client) {
            return false;
        }
        self.feed = self.feed.renew(client.clone());
        self.client = client.clone();
        self.link = self.feed.link();
        true
    }
}

impl FleetApi {
    /// Follows `fleet` while the handle is held: its event stream opens as
    /// soon as a token is saved for its address. Every handle for a fleet
    /// shares one stream.
    pub fn follow(&mut self, fleet: &str, cx: &mut Context<Self>) -> FleetFollow {
        let holder = self
            .interest
            .fleets
            .entry(fleet.to_owned())
            .or_insert_with(|| Arc::new(()))
            .clone();
        self.reconcile(cx);
        FleetFollow {
            fleet: fleet.to_owned(),
            _holder: holder,
        }
    }

    /// Starts a feed for each followed fleet with a ready client, and stops
    /// feeds nothing follows any more or whose token or address changed.
    pub(super) fn reconcile(&mut self, cx: &mut Context<Self>) {
        self.interest
            .fleets
            .retain(|_, holder| Arc::strong_count(holder) > 1);
        let wanted: BTreeMap<String, FleetClient> = self
            .interest
            .fleets
            .keys()
            .filter_map(|fleet| Some((fleet.clone(), self.client(fleet).ok()?)))
            .collect();
        self.feeds.retain(|fleet, followed| {
            wanted
                .get(fleet)
                .is_some_and(|client| followed.keep_for(client))
        });
        for (fleet, client) in wanted {
            self.feeds
                .entry(fleet)
                .or_insert_with(|| Followed::start(client));
        }
        self.sync_agents();
        self.keep_ticking(cx);
    }

    /// Checks followed fleets on a timer while any are followed.
    fn keep_ticking(&mut self, cx: &mut Context<Self>) {
        if self.ticking || self.interest.fleets.is_empty() {
            return;
        }
        self.ticking = true;
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(TICK).await;
                match this.update(cx, Self::tick) {
                    Ok(true) => {}
                    _ => return,
                }
            }
        })
        .detach();
    }

    /// One check of the followed fleets; whether to keep checking.
    fn tick(&mut self, cx: &mut Context<Self>) -> bool {
        let interested = self.interest.fleets.len();
        self.interest
            .fleets
            .retain(|_, holder| Arc::strong_count(holder) > 1);
        self.feeds
            .retain(|fleet, _| self.interest.fleets.contains_key(fleet));
        self.sync_agents();
        let mut news = self.interest.fleets.len() != interested;
        for followed in self.feeds.values_mut() {
            let revision = followed.feed.revision();
            if std::mem::replace(&mut followed.revision, revision) != revision {
                followed.link = followed.feed.link();
                news = true;
            }
        }
        if news {
            self.revision = self.revision.wrapping_add(1);
            cx.notify();
        }
        self.ticking = !self.interest.fleets.is_empty();
        self.ticking
    }
}
