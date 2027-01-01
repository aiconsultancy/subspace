//! What the API announces of the channel statuses a person can see, so a
//! Space reads a fleet's when they change and not on a clock.

use std::collections::{BTreeMap, BTreeSet};

use serde::Deserialize;

use crate::live::{News, Record, Updates, follow_updates};
use crate::model::Page;
use crate::{Backend, Client, Error};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelUpdate {
    /// Every change to an [announced fleet](Client::announced_fleets) is
    /// announced from here on; those before it were not. An API older than
    /// the announcements never says this.
    Announcing,
    /// The statuses of the fleet with this ID changed.
    Changed(String),
    /// What the person may see changed.
    AccessChanged,
    /// The stream dropped, and nothing is announced until it is open again.
    Lost,
    /// The stream is open again and nothing was missed. What was announced
    /// before still is.
    Resumed,
}

/// Announcements while it lives. Dropping it stops the stream.
pub type ChannelUpdates = Updates<ChannelUpdate>;

// qual:allow(coupling, oi) reason: "Following the statuses checks the client's backend and live switch, then hands a clone to the stream's thread."
impl Client {
    /// Follows the statuses of the person's fleets. None when this client
    /// has no update stream: another backend, or live updates off.
    pub fn follow_channel_statuses(&self) -> Option<ChannelUpdates> {
        if !self.live || self.backend != Backend::Subspace {
            return None;
        }
        follow_updates(self, BTreeSet::new(), channel_update)
    }

    /// The IDs of the fleets whose changes the API announces to the person:
    /// those they operate. One they only observe is read but not announced.
    pub fn announced_fleets(&self) -> Result<BTreeSet<String>, Error> {
        #[derive(Deserialize)]
        struct Role {
            id: String,
            role: String,
        }
        let fleets: Page<Role> = self.get(&["me", "fleets"], &[])?;
        let operated = fleets.items.into_iter().filter(|it| it.role != "observer");
        Ok(operated.map(|fleet| fleet.id).collect())
    }

    /// How many requests wait for the person in each fleet that they operate.
    pub fn channel_request_counts(&self) -> Result<BTreeMap<String, usize>, Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Waiting {
            fleet_id: String,
            count: usize,
        }
        let fleets: Page<Waiting> = self.get(&["me", "channel-request-counts"], &[])?;
        let counts = fleets.items.into_iter().map(|it| (it.fleet_id, it.count));
        Ok(counts.collect())
    }
}

fn channel_update(news: News) -> Option<ChannelUpdate> {
    match news {
        News::Open { badges: true, .. } => Some(ChannelUpdate::Announcing),
        News::Hint(Record::ChannelStatusChanged(hint)) => {
            Some(ChannelUpdate::Changed(hint.fleet_id))
        }
        News::Hint(Record::AccessChanged) => Some(ChannelUpdate::AccessChanged),
        News::Lost => Some(ChannelUpdate::Lost),
        News::Resumed => Some(ChannelUpdate::Resumed),
        News::Open { badges: false, .. } | News::Hint(_) => None,
    }
}
