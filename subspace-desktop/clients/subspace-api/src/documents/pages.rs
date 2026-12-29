//! Pages in a project or initiative home, in their sibling order.

use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use ureq::http::StatusCode;

use super::{
    CoreDocument, DocumentAncestor, DocumentHome, DocumentType, DocumentWriteError,
    ProjectDocument,
    requests::{Request, WriteMethod},
    shared::ArchivedPolicy,
};
use crate::{Client, Error, PageRequest, backend::Feature, model::Page, transport::PAGE_SIZE};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DocumentHomeRef<'a> {
    Project(&'a str),
    Initiative(&'a str),
}

impl DocumentHomeRef<'_> {
    pub(super) fn payload(self) -> Value {
        match self {
            Self::Project(id) => json!({"kind": "project", "projectId": id}),
            Self::Initiative(id) => json!({"kind": "initiative", "initiativeId": id}),
        }
    }

    pub(super) fn filters(self) -> [(String, String); 2] {
        let (kind, id) = match self {
            Self::Project(id) => ("project", id),
            Self::Initiative(id) => ("initiative", id),
        };
        [
            ("homeKind".into(), kind.into()),
            ("homeId".into(), id.into()),
        ]
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DocumentPage {
    pub id: String,
    pub title: String,
    pub version: u32,
    pub revision_number: u32,
    pub last_saved_at: DateTime<Utc>,
    pub parent_id: Option<String>,
    #[serde(default)]
    pub child_count: u32,
    pub home: Option<DocumentHome>,
    pub archived_at: Option<DateTime<Utc>>,
    pub document_type: Option<DocumentType>,
}

/// What a page's path says of one above it. Its revision is 0 until it is read.
impl From<&DocumentAncestor> for ProjectDocument {
    fn from(page: &DocumentAncestor) -> Self {
        Self {
            id: page.id.clone(),
            title: page.title.clone(),
            revision_number: 0,
            archived_at: None,
            document_type: None,
            last_edited_at: None,
            already_referenced: false,
            version: None,
            home: None,
        }
    }
}

impl From<DocumentPage> for ProjectDocument {
    fn from(page: DocumentPage) -> Self {
        Self {
            id: page.id,
            title: page.title,
            revision_number: page.revision_number,
            archived_at: page.archived_at.map(|at| at.to_rfc3339()),
            document_type: page.document_type,
            last_edited_at: Some(page.last_saved_at),
            already_referenced: false,
            version: Some(page.version),
            home: page.home,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DocumentPosition<'a> {
    Before(&'a str),
    After(&'a str),
}

impl DocumentPosition<'_> {
    pub(super) fn payload(self) -> Value {
        match self {
            Self::Before(sibling) => json!({"before": sibling}),
            Self::After(sibling) => json!({"after": sibling}),
        }
    }
}

// qual:allow(coupling, oi) reason: "The page API composes the existing document transport and scoped pagination."
impl Client {
    /// Lists the root pages of a home, or the children of one parent.
    pub fn document_pages(
        &self,
        home: DocumentHomeRef<'_>,
        parent: Option<&str>,
        page: &PageRequest,
    ) -> Result<Page<DocumentPage>, Error> {
        let mut query = page.parameters(PAGE_SIZE)?;
        query.extend(home.filters());
        query.extend([
            ("parentId".into(), parent.unwrap_or("none").into()),
            ("sort".into(), "position".into()),
        ]);
        self.read_documents(Request {
            path: vec!["documents"],
            query,
            feature: Some(Feature::DocumentNesting),
            ..Default::default()
        })
    }

    /// Lists every level for the move dialog. Archived descendants still count
    /// towards the nesting limit, even when the visible child count is zero.
    pub fn document_tree(&self, home: DocumentHomeRef<'_>) -> Result<Vec<DocumentPage>, Error> {
        crate::collect_pages(|page| {
            let mut query = page.parameters(PAGE_SIZE)?;
            query.extend(home.filters());
            query.extend([
                ("includeArchived".into(), "true".into()),
                ("sort".into(), "position".into()),
            ]);
            self.read_documents(Request {
                path: vec!["documents"],
                query,
                feature: Some(Feature::DocumentNesting),
                ..Default::default()
            })
        })
    }

    /// Creates a last child only if its parent is still in the chosen home.
    pub fn create_document_page(
        &self,
        home: DocumentHomeRef<'_>,
        parent: &str,
        title: &str,
        content: &str,
        document_type: Option<&str>,
    ) -> Result<CoreDocument, DocumentWriteError> {
        let mut body =
            json!({"home": home.payload(), "parentId": parent, "title": title, "content": content});
        if let Some(id) = document_type {
            body["documentTypeId"] = json!(id);
        }
        self.write_core_document(
            Request {
                path: vec!["documents"],
                body,
                feature: Some(Feature::DocumentNesting),
                ..Default::default()
            },
            StatusCode::CREATED,
            WriteMethod::Post,
        )
    }

    /// Pass the current parent and place the page before or after a neighbour
    /// to move up or down. A missing parent moves it to the top level.
    pub fn set_document_parent(
        &self,
        document: &str,
        version: u32,
        parent: Option<&str>,
        position: Option<DocumentPosition<'_>>,
    ) -> Result<CoreDocument, DocumentWriteError> {
        let mut body = json!({"version": version, "parentId": parent});
        if let Some(position) = position {
            body["position"] = position.payload();
        }
        let result = self.write_core_document(
            Request {
                path: vec!["documents", document, "parent"],
                body,
                feature: Some(Feature::DocumentNesting),
                ..Default::default()
            },
            StatusCode::OK,
            WriteMethod::Put,
        );
        self.resolve_document_conflict(document, version, result, ArchivedPolicy::Refuse)
    }
}
