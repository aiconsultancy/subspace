//! Incremental UTF-8 SSE framing. Bounds include unknown fields and comments.
use super::LiveError;
use serde::Deserialize;
use std::collections::VecDeque;

const MAX_EVENT_BYTES: usize = 64 * 1024;

/// One issue hint. The visible state is read again through the REST API.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct IssueChanged {
    pub project_key: String,
    pub issue_id: String,
    pub identifier: String,
    #[serde(default)]
    pub parent_identifier: Option<String>,
    pub version: i64,
    #[serde(default)]
    pub audit_id: Option<String>,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub actor_type: Option<String>,
    #[serde(default)]
    pub occurred_at: Option<String>,
}

/// One decision hint. The decision and its comments are read again
/// through the REST API.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionChanged {
    pub decision_id: String,
    pub project_id: String,
    pub identifier: String,
    pub action: DecisionAction,
    #[serde(default)]
    pub actor_type: Option<String>,
}

impl DecisionChanged {
    /// Whether the decision's comments changed, rather than the decision.
    pub fn touches_comments(&self) -> bool {
        matches!(
            self.action,
            DecisionAction::CommentCreated
                | DecisionAction::CommentEdited
                | DecisionAction::CommentDeleted
        )
    }
}

/// What happened to a decision. An action this client does not know reads
/// as `Other`, and the decision is read again all the same.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[non_exhaustive]
pub enum DecisionAction {
    #[serde(rename = "decision.logged")]
    Logged,
    #[serde(rename = "decision.statusChanged")]
    StatusChanged,
    #[serde(rename = "decision.updated")]
    Updated,
    #[serde(rename = "decision.superseded")]
    Superseded,
    #[serde(rename = "decision.answerChanged")]
    AnswerChanged,
    #[serde(rename = "comment.created")]
    CommentCreated,
    #[serde(rename = "comment.edited")]
    CommentEdited,
    #[serde(rename = "comment.deleted")]
    CommentDeleted,
    #[serde(other)]
    Other,
}

/// One document hint. The affected document or comments are read again
/// through the REST API.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DocumentChanged {
    pub document_id: String,
    pub comment_id: Option<String>,
    action: DocumentAction,
}

impl DocumentChanged {
    /// Reload the loaded roots and any open replies for this document.
    pub fn touches_comments(&self) -> bool {
        self.action != DocumentAction::RevisionCreated
    }

    /// Reload the open document, if this is its ID, and the visible page
    /// tree. An event does not carry the document's parent or home.
    pub fn touches_document_and_pages(&self) -> bool {
        self.action != DocumentAction::CommentChanged
    }
}

/// Which part of the document changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
enum DocumentAction {
    #[serde(
        rename = "comment.created",
        alias = "comment.edited",
        alias = "comment.deleted",
        alias = "comment.resolved"
    )]
    CommentChanged,
    #[serde(rename = "revision.created")]
    RevisionCreated,
    #[serde(other)]
    Other,
}

/// The fleet whose channel statuses changed. The count that comes with it is
/// not enough here: a person is told of each request, so all are read again.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChannelStatusChanged {
    pub(crate) fleet_id: String,
}

/// What `ready` says, which is nothing on an older API.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub(crate) struct Ready {
    /// Changes of the person's notifications and channel statuses are told.
    pub(crate) badges: bool,
    /// Whatever was missed since the position that was sent follows.
    pub(crate) resumed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Record {
    Ready(Ready),
    AccessChanged,
    /// The projects, initiatives or fleets changed for somebody who sees them
    /// all, and not what they may see.
    DirectoryChanged,
    /// The person's own notifications changed.
    NotificationsChanged,
    Changed(IssueChanged),
    DecisionChanged(DecisionChanged),
    DocumentChanged(DocumentChanged),
    ChannelStatusChanged(ChannelStatusChanged),
    Other,
}

#[derive(Default)]
pub(super) struct Records {
    /// Each with the position that it takes the reader to.
    pub(super) ready: VecDeque<(Record, Option<String>)>,
    line: Vec<u8>,
    name: String,
    id: Option<String>,
    data: Vec<u8>,
    /// CR already ended the line. Consume an LF if the next chunk starts with one.
    skip_lf: bool,
    started: bool,
    size: usize,
}

impl Records {
    pub(super) fn push(&mut self, chunk: &[u8]) -> Result<(), LiveError> {
        for &byte in chunk {
            if std::mem::take(&mut self.skip_lf) && byte == b'\n' {
                continue;
            }
            self.size += 1;
            if self.size > MAX_EVENT_BYTES {
                return Err(LiveError::Protocol);
            }
            if matches!(byte, b'\r' | b'\n') {
                self.skip_lf = byte == b'\r';
                self.end_line()?;
            } else {
                self.line.push(byte);
            }
        }
        Ok(())
    }

    fn end_line(&mut self) -> Result<(), LiveError> {
        let mut line = std::str::from_utf8(&self.line).map_err(|_| LiveError::Protocol)?;
        if !std::mem::replace(&mut self.started, true) {
            line = line.trim_start_matches('\u{feff}');
        }
        if line.is_empty() {
            let (record, id) = (self.record()?, self.id.take());
            // A position without an event: something that is not for this reader.
            if let Some(record) = record.or(id.as_ref().map(|_| Record::Other)) {
                self.ready.push_back((record, id));
            }
            self.size = 0;
            self.name.clear();
            self.data.clear();
        } else {
            let (name, value) = line.split_once(':').unwrap_or((line, ""));
            let value = value.strip_prefix(' ').unwrap_or(value);
            match name {
                "event" => {
                    self.name.clear();
                    self.name.push_str(value);
                }
                "data" => {
                    self.data.extend_from_slice(value.as_bytes());
                    self.data.push(b'\n');
                }
                "id" => self.id = Some(value.to_owned()),
                _ => {}
            }
        }
        self.line.clear();
        Ok(())
    }

    fn record(&self) -> Result<Option<Record>, LiveError> {
        let Some((_, data)) = self.data.split_last() else {
            return Ok(None);
        };
        match self.name.as_str() {
            "ready" => {
                let ready: Option<Ready> = serde_json::from_slice(data).unwrap_or_default();
                Ok(Some(Record::Ready(ready.unwrap_or_default())))
            }
            "accessChanged" => Ok(Some(Record::AccessChanged)),
            "directoryChanged" => Ok(Some(Record::DirectoryChanged)),
            "notificationsChanged" => Ok(Some(Record::NotificationsChanged)),
            "issueChanged" => serde_json::from_slice(data)
                .map(|hint| Some(Record::Changed(hint)))
                .map_err(|_| LiveError::Protocol),
            "decisionChanged" => serde_json::from_slice(data)
                .map(|hint| Some(Record::DecisionChanged(hint)))
                .map_err(|_| LiveError::Protocol),
            "documentChanged" => serde_json::from_slice(data)
                .map(|hint| Some(Record::DocumentChanged(hint)))
                .map_err(|_| LiveError::Protocol),
            "channelStatusChanged" => serde_json::from_slice(data)
                .map(|hint| Some(Record::ChannelStatusChanged(hint)))
                .map_err(|_| LiveError::Protocol),
            _ => Ok(Some(Record::Other)),
        }
    }
}
