//! Record and input types for the shared document routes.

use chrono::{DateTime, Utc};
use serde::Deserialize;

use super::super::DocumentType;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct CoreDocument {
    pub id: String,
    pub org_id: String,
    pub title: String,
    pub content: String,
    pub version: u32,
    pub revision_number: u32,
    pub archived_at: Option<DateTime<Utc>>,
    pub document_type: Option<DocumentType>,
    pub home: Option<DocumentHome>,
    pub last_saved_at: DateTime<Utc>,
    pub last_saved_by: Option<DocumentPerson>,
    pub parent_id: Option<String>,
    #[serde(default)]
    pub child_count: u32,
    #[serde(default)]
    pub path: Vec<DocumentAncestor>,
    pub subscription: Option<crate::model::IssueSubscription>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct DocumentAncestor {
    pub id: String,
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct DocumentHome {
    pub kind: DocumentHomeKind,
    pub id: String,
    pub name: String,
    /// The reader checks the initiative itself, which can differ from channel membership.
    #[serde(skip)]
    pub initiative_access: Option<crate::model::InitiativeAccess>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(from = "String")]
pub enum DocumentHomeKind {
    Project,
    Initiative,
    Organisation,
    Other(String),
}

impl From<String> for DocumentHomeKind {
    fn from(kind: String) -> Self {
        match kind.as_str() {
            "project" => Self::Project,
            "initiative" => Self::Initiative,
            "organisation" | "organization" => Self::Organisation,
            _ => Self::Other(kind),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DocumentPerson {
    pub user_id: String,
    pub display_name: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DocumentRevisionSummary {
    pub id: String,
    pub number: u32,
    pub saved_at: DateTime<Utc>,
    pub saved_by: Option<DocumentPerson>,
    pub is_current: bool,
    pub restored_from_revision_id: Option<String>,
    pub restored_from_revision_number: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DocumentRevision {
    #[serde(flatten)]
    pub summary: DocumentRevisionSummary,
    pub title: String,
    pub content: String,
    pub document_id: String,
    pub document_version: u32,
    pub current_revision_number: u32,
    pub is_archived: bool,
    pub older_revision_id: Option<String>,
    pub newer_revision_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct DocumentReferenceTarget {
    pub kind: String,
    pub id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct DocumentReferenceProject {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct DocumentUse {
    pub target: DocumentReferenceTarget,
    pub label: String,
    pub archived: bool,
    pub project: Option<DocumentReferenceProject>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DocumentUses {
    pub items: Vec<DocumentUse>,
    pub next_cursor: Option<String>,
    pub total_count: u32,
}

#[non_exhaustive]
pub struct DocumentEdit<'a> {
    pub version: u32,
    pub base_revision: u32,
    pub title: &'a str,
    pub content: &'a str,
    /// Omit to keep the current type. Supply `Some(None)` to clear it.
    pub document_type_id: Option<Option<&'a str>>,
}

impl<'a> DocumentEdit<'a> {
    pub fn new(version: u32, base_revision: u32, title: &'a str, content: &'a str) -> Self {
        Self {
            version,
            base_revision,
            title,
            content,
            document_type_id: None,
        }
    }

    /// Set a type, or pass `None` to clear it.
    pub fn with_document_type(mut self, type_id: Option<&'a str>) -> Self {
        self.document_type_id = Some(type_id);
        self
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArchiveChildren {
    MoveUp,
    Archive,
}
