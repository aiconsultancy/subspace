//! The signed-in person's notifications, their unread counts and the filters
//! both take, as `/api/v1/notifications` serves them. A type the desktop
//! does not know yet still reads: its name stays as sent.

use serde::{Deserialize, Serialize};

/// The kinds of notification the API sends today.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum NotificationType {
    Mentioned,
    IssueAssigned,
    IssueStateChanged,
    IssueCommentAdded,
    DecisionAnswerChanged,
    DecisionCommentAdded,
    DocumentCommentAdded,
    DocumentRevisionAdded,
}

impl NotificationType {
    pub const ALL: [Self; 8] = [
        Self::Mentioned,
        Self::IssueAssigned,
        Self::IssueStateChanged,
        Self::IssueCommentAdded,
        Self::DecisionAnswerChanged,
        Self::DecisionCommentAdded,
        Self::DocumentCommentAdded,
        Self::DocumentRevisionAdded,
    ];

    /// The API's name for the type.
    pub fn name(self) -> &'static str {
        match self {
            Self::Mentioned => "mentioned",
            Self::IssueAssigned => "issueAssigned",
            Self::IssueStateChanged => "issueStateChanged",
            Self::IssueCommentAdded => "issueCommentAdded",
            Self::DecisionAnswerChanged => "decisionAnswerChanged",
            Self::DecisionCommentAdded => "decisionCommentAdded",
            Self::DocumentCommentAdded => "documentCommentAdded",
            Self::DocumentRevisionAdded => "documentRevisionAdded",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.name() == name)
    }

    /// Whether the type names the person: a mention or an assignment. The
    /// API counts these as important whoever sent them.
    pub fn names_the_person(self) -> bool {
        matches!(self, Self::Mentioned | Self::IssueAssigned)
    }
}

/// Who sent a notification: a person, or an agent (or no one, which the
/// API counts with the agents).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NotificationFrom {
    People,
    Agents,
}

impl NotificationFrom {
    /// The API's name for the group.
    pub fn name(self) -> &'static str {
        match self {
            Self::People => "people",
            Self::Agents => "agents",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        [Self::People, Self::Agents]
            .into_iter()
            .find(|from| from.name() == name)
    }
}

/// One notification. Its title and text stay out of logs.
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Notification {
    pub id: String,
    /// The API's type name; see [`Notification::kind`].
    #[serde(rename = "type")]
    pub type_name: String,
    /// The issue's, the decision's or the document's title.
    pub title: String,
    /// One line, such as "Grace Fixture mentioned you."
    pub body: String,
    pub is_read: bool,
    pub created_at: chrono::DateTime<chrono::Utc>,
    #[serde(default)]
    pub issue_id: Option<String>,
    #[serde(default)]
    pub decision_id: Option<String>,
    #[serde(default)]
    pub document_id: Option<String>,
    #[serde(default)]
    pub comment_id: Option<String>,
    #[serde(default)]
    pub actor_user_id: Option<String>,
    /// `human` or `agent`, or none for a change no one made.
    #[serde(default)]
    pub actor_kind: Option<String>,
    /// The key of the record it is about, such as `SUB-12`. The outer `None`
    /// is an older API's, which does not say; the inner one a record's
    /// without a key, such as a document.
    #[serde(
        default,
        deserialize_with = "sent",
        skip_serializing_if = "Option::is_none"
    )]
    pub record_identifier: Option<Option<String>>,
}

/// Keeps a null that was sent apart from a field that was not.
fn sent<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<String>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}

impl std::fmt::Debug for Notification {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Notification")
            .field("id", &self.id)
            .field("type_name", &self.type_name)
            .field("title", &"[redacted]")
            .field("body", &"[redacted]")
            .field("is_read", &self.is_read)
            .field("created_at", &self.created_at)
            .finish_non_exhaustive()
    }
}

impl Notification {
    /// The type, when the desktop knows it.
    pub fn kind(&self) -> Option<NotificationType> {
        NotificationType::parse(&self.type_name)
    }

    /// People when a person sent it; agents for an agent or no one.
    pub fn from(&self) -> NotificationFrom {
        if self.actor_kind.as_deref() == Some("human") {
            NotificationFrom::People
        } else {
            NotificationFrom::Agents
        }
    }

    /// The API's rule: a mention, an assignment, or anything from a person.
    pub fn important(&self) -> bool {
        important(self.kind(), self.from())
    }
}

/// Whether a notification of `kind` from `from` is important, by the API's
/// rule. An unknown type counts by its sender alone.
pub fn important(kind: Option<NotificationType>, from: NotificationFrom) -> bool {
    kind.is_some_and(NotificationType::names_the_person) || from == NotificationFrom::People
}

/// The unread notifications, by type and sender.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[non_exhaustive]
pub struct UnreadCounts {
    pub total: u32,
    pub groups: Vec<UnreadGroup>,
}

/// How many unread notifications of one type came from one group.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[non_exhaustive]
pub struct UnreadGroup {
    #[serde(rename = "type")]
    pub type_name: String,
    pub from: String,
    pub count: u32,
}

impl UnreadGroup {
    pub fn new(kind: NotificationType, from: NotificationFrom, count: u32) -> Self {
        Self {
            type_name: kind.name().into(),
            from: from.name().into(),
            count,
        }
    }

    pub fn kind(&self) -> Option<NotificationType> {
        NotificationType::parse(&self.type_name)
    }

    /// The group's sender; an unknown name counts with the agents, as the
    /// API counts no one.
    pub fn sender(&self) -> NotificationFrom {
        NotificationFrom::parse(&self.from).unwrap_or(NotificationFrom::Agents)
    }

    pub fn important(&self) -> bool {
        important(self.kind(), self.sender())
    }
}

/// What a list, a count or Mark read takes: types (none for every type), a
/// sender group and whether only important ones count.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NotificationFilter {
    pub types: Vec<NotificationType>,
    pub from: Option<NotificationFrom>,
    pub important: bool,
}

impl NotificationFilter {
    /// The filter as query parameters.
    pub(crate) fn query(&self) -> Vec<(String, String)> {
        self.fields()
            .into_iter()
            .map(|(name, value)| (name.to_owned(), query_value(&value)))
            .collect()
    }

    /// The filter as Mark read's body, which names only what it narrows.
    pub(crate) fn body(&self) -> serde_json::Value {
        let fields = self.fields().into_iter();
        let body: serde_json::Map<String, serde_json::Value> = fields
            .map(|(name, value)| (name.to_owned(), value))
            .collect();
        body.into()
    }

    /// What the filter narrows, by name, as the body spells it.
    fn fields(&self) -> Vec<(&'static str, serde_json::Value)> {
        let names: Vec<&str> = self.types.iter().map(|kind| kind.name()).collect();
        let types = (!names.is_empty()).then(|| ("types", names.into()));
        let from = self.from.map(|from| ("from", from.name().into()));
        let important = self.important.then(|| ("important", true.into()));
        [types, from, important].into_iter().flatten().collect()
    }
}

/// A body value as a query parameter: a list joins with commas.
fn query_value(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Array(items) => {
            let items: Vec<&str> = items.iter().filter_map(serde_json::Value::as_str).collect();
            items.join(",")
        }
        serde_json::Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

/// Whether the person follows an issue, and whether they chose to.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct IssueSubscription {
    pub subscribed: bool,
    #[serde(default)]
    pub explicit_choice: bool,
}

/// Someone in the organisation who can send a notification: a person or an
/// agent, as the user list names them.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Actor {
    pub id: String,
    pub display_name: String,
    /// `human` or `agent`.
    #[serde(default)]
    pub kind: Option<String>,
}
