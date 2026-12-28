//! Pages in a project or initiative home, in their sibling order.

use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use ureq::http::StatusCode;

use super::{
    CoreDocument, DocumentHome, DocumentType, DocumentWriteError,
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
    // qual:api — for the Projects Space document views.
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

    /// Creates a last child, inheriting the parent's home.
    // qual:api — for the Projects Space document views.
    pub fn create_document_page(
        &self,
        parent: &str,
        title: &str,
        content: &str,
        document_type: Option<&str>,
    ) -> Result<CoreDocument, DocumentWriteError> {
        let mut body = json!({"parentId": parent, "title": title, "content": content});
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
    // qual:api — for the Projects Space document views.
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
