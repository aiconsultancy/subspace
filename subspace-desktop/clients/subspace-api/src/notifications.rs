//! The signed-in person's notifications: pages of them, the unread counts,
//! marking them read or unread, and following an issue. The API has no live
//! notification event, so a reader asks again when it has reason to.

use crate::issue_writes::choices::all_pages;
use crate::model::{
    Actor, IssueSubscription, Notification, NotificationFilter, Page, UnreadCounts,
};
use crate::query::MAX_LIST_PAGE_SIZE;
use crate::{Client, Error, PageRequest, transport};

const ROUTE: &str = "notifications";

/// What following an issue now is, as the API confirmed it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct SubscriptionChange {
    pub issue_id: String,
    #[serde(flatten)]
    pub subscription: IssueSubscription,
}

#[derive(serde::Deserialize)]
struct Marked {
    count: u32,
}

// qual:allow(coupling, oi) reason: "The notification routes compose the account lease, paged reads and single-attempt writes."
impl Client {
    /// One page of notifications that match `filter`, newest first; only
    /// unread ones when `unread_only` holds.
    pub fn notifications(
        &self,
        filter: &NotificationFilter,
        unread_only: bool,
        page: &PageRequest,
    ) -> Result<Page<Notification>, Error> {
        self.current()?;
        let mut query = page.parameters(MAX_LIST_PAGE_SIZE)?;
        query.extend(filter.query());
        if unread_only {
            query.push(("unreadOnly".into(), "true".into()));
        }
        let page = self.get(&[ROUTE], &query)?;
        self.current()?;
        Ok(page)
    }

    /// Every unread notification by type and sender. One unfiltered read
    /// gives a Space's badge, its filters' counts and what Mark read covers.
    pub fn notification_counts(&self) -> Result<UnreadCounts, Error> {
        self.current()?;
        let counts = self.get(&[ROUTE, "unread-counts"], &[])?;
        self.current()?;
        Ok(counts)
    }

    /// The ids of every unread notification that matches `filter`, so a
    /// Mark read that covers them can be undone.
    pub fn unread_notification_ids(
        &self,
        filter: &NotificationFilter,
    ) -> Result<Vec<String>, Error> {
        let items = all_pages(|page| self.notifications(filter, true, page))?;
        Ok(items.into_iter().map(|item| item.id).collect())
    }

    /// Everyone who can send a notification, people and agents, so the
    /// inbox can name a sender from the id it gives.
    pub fn notification_actors(&self) -> Result<Vec<Actor>, Error> {
        self.current()?;
        let actors = all_pages(|page| self.get(&["users"], &page.parameters(MAX_LIST_PAGE_SIZE)?))?;
        self.current()?;
        Ok(actors)
    }

    /// Marks one notification read or unread, and returns it as it is now.
    pub fn mark_notification(&self, id: &str, read: bool) -> Result<Notification, Error> {
        transport::validate_segments(std::iter::once(id))?;
        let state = if read { "read" } else { "unread" };
        self.notification_write(&[ROUTE, id, state], &serde_json::json!({}))
    }

    /// Marks read every unread notification that matches `filter`, and
    /// returns how many changed.
    pub fn mark_notifications_read(&self, filter: &NotificationFilter) -> Result<u32, Error> {
        let marked: Marked = self.notification_write(&[ROUTE, "read-all"], &filter.body())?;
        Ok(marked.count)
    }

    /// Follows or stops following the issue `reference`, an identifier or
    /// an id. Mentions and assignments reach the person either way.
    pub fn set_issue_subscription(
        &self,
        reference: &str,
        subscribed: bool,
    ) -> Result<SubscriptionChange, Error> {
        transport::validate_segments(std::iter::once(reference))?;
        self.current()?;
        let url = self.endpoint(&["issues", reference, "subscription"], &[])?;
        let body = serde_json::json!({ "subscribed": subscribed });
        let response = transport::put_json(self, &url, &body, transport::READ_TIMEOUT)
            .map_err(|error| crate::route::blocking_failure(&error))?;
        let change = self.read(transport::check_response(response)?)?;
        self.current()?;
        Ok(change)
    }

    fn notification_write<T: serde::de::DeserializeOwned>(
        &self,
        path: &[&str],
        body: &serde_json::Value,
    ) -> Result<T, Error> {
        self.current()?;
        let url = self.endpoint(path, &[])?;
        let response = transport::post_json(self, &url, body, transport::READ_TIMEOUT)
            .map_err(|error| crate::route::blocking_failure(&error))?;
        let value = self.read(transport::check_response(response)?)?;
        self.current()?;
        Ok(value)
    }
}

/// A short text preview. Link destinations, member IDs and inline media
/// references stay out of the inspector.
pub fn comment_excerpt(body: &str) -> String {
    const PREVIEW_CHARS: usize = 360;
    let Ok(node) = markdown::to_mdast(body, &markdown::ParseOptions::gfm()) else {
        return String::new();
    };
    let plain = node.to_string();
    let mut chars = plain.trim().chars();
    let mut text: String = chars.by_ref().take(PREVIEW_CHARS).collect();
    if chars.next().is_some() {
        text.push('…');
    }
    text
}

#[cfg(test)]
mod tests {
    use super::comment_excerpt;

    #[test]
    fn excerpts_drop_destinations_and_stop_on_a_character_boundary() {
        assert_eq!(
            comment_excerpt("@[Ada](member:fixture) **ready**"),
            "@Ada ready"
        );
        assert_eq!(
            comment_excerpt(&"ø".repeat(361)),
            format!("{}…", "ø".repeat(360))
        );
    }
}
