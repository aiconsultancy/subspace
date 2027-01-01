//! Read a single fleet snapshot or page through one channel's previous briefings.
//! Keep these personal responses in the signed-in session only.
use crate::{Backend, Client, Error};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

mod updates;
pub use crate::live::ASK_AGAIN;
pub use updates::{ChannelUpdate, ChannelUpdates};

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelStatus {
    pub ship_id: Option<String>,
    pub enabled: bool,
    pub freshness: String,
    /// Absent on servers that only generate a tracker summary.
    #[serde(default)]
    pub confirmed: bool,
    /// When the officer last renewed it. An officer that stops is overdue
    /// after three minutes, and nothing announces that. Older servers omit this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<DateTime<Utc>>,
    pub current: Option<Briefing>,
    pub actions: Vec<Action>,
    #[serde(default)]
    pub history: Vec<Briefing>,
    pub next_before: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Briefing {
    pub revision: u64,
    pub author: String,
    pub updated_at: String,
    pub headline: String,
    pub body: String,
    pub next_step: String,
    pub phase: String,
    pub generated: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    /// Origin for a channel request also shown in the fleet briefing.
    pub ship_id: Option<String>,
    /// Exact IRC root in the origin channel. Older servers omit this.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_root_id: Option<String>,
    pub id: String,
    pub kind: String,
    pub reference: String,
    pub title: String,
    pub urgent: bool,
    pub created_at: String,
}

impl Client {
    /// Starbase and all visible ships, including the reader's current actions.
    pub fn channel_statuses(&self, fleet_id: &str) -> Result<Vec<ChannelStatus>, Error> {
        #[derive(Deserialize)]
        struct Snapshot {
            items: Vec<ChannelStatus>,
        }
        let snapshot: Snapshot = self.read_status(fleet_id, "channel-statuses", &[])?;
        Ok(snapshot.items)
    }

    /// Omit the ship for Starbase. A history cursor is exclusive.
    pub fn channel_status(
        &self,
        fleet_id: &str,
        ship_id: Option<&str>,
        before: Option<u64>,
    ) -> Result<ChannelStatus, Error> {
        let mut query = Vec::new();
        if let Some(id) = ship_id {
            query.push(("shipId".into(), id.to_owned()));
        }
        if let Some(cursor) = before {
            query.push(("before".into(), cursor.to_string()));
        }
        let page: ChannelStatus = self.read_status(fleet_id, "channel-status", &query)?;
        if page.ship_id.as_deref() != ship_id
            || page.next_before == Some(0)
            || before.is_some_and(|id| page.next_before.is_some_and(|next| next >= id))
        {
            return Err(Error::InvalidResponse);
        }
        Ok(page)
    }

    fn read_status<T: serde::de::DeserializeOwned>(
        &self,
        fleet_id: &str,
        resource: &str,
        query: &[(String, String)],
    ) -> Result<T, Error> {
        if self.backend != Backend::Subspace {
            return Err(Error::Unsupported);
        }
        self.current()?;
        let response = self.get(&["fleets", fleet_id, resource], query)?;
        self.current()?;
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use crate::{Client, Error};
    use serde_json::json;
    use subspace_framework::client_test_support::Mock;

    #[test]
    fn fleet_snapshot_and_history_keep_actions_separate() {
        let server = Mock::new(|request| {
            let item = json!({"shipId":null,"enabled":true,"freshness":"pending","current":null,
                "actions":[{"id":"a","kind":"decision","reference":"D-00001-DEMO",
                "title":"Continue?","urgent":false,"createdAt":"2026-03-04T10:00:00Z"}]});
            let body = match request.path.as_str() {
                "/api/v1/fleets/f/channel-statuses" => json!({"items":[item]}),
                "/api/v1/fleets/f/channel-status" => item,
                "/api/v1/fleets/f/channel-status?shipId=s&before=8" => json!({
                    "shipId":"s","enabled":true,"freshness":"current","current":null,
                    "actions":[],"nextBefore":7,"history":[{"revision":7,"author":"owl",
                    "updatedAt":"2026-03-04T10:00:00Z","headline":"Done","body":"",
                    "phase":"completed","nextStep":"","generated":true}]}),
                _ => return (404, String::new()),
            };
            (200, body.to_string())
        });
        let api = Client::loopback(&format!("{}/api", server.base_url()), None).unwrap();
        let fleet = api.channel_statuses("f").unwrap();
        assert_eq!(fleet[0].actions[0].reference, "D-00001-DEMO");
        assert_eq!(api.channel_status("f", None, None).unwrap(), fleet[0]);
        let page = api.channel_status("f", Some("s"), Some(8)).unwrap();
        assert_eq!(page.history[0].revision, 7);
        assert_eq!(page.next_before, Some(7));
        assert_eq!(api.channel_statuses("other"), Err(Error::NotFound));
    }
}
