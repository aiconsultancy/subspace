//! Document reads on the configured service. Issue documents have revisions
//! and are independent of the issue's uploaded files.

mod comments;
mod drafts;
mod favourites;
mod links;
mod older;
mod pages;
#[cfg(feature = "gpui")]
pub mod previews;
mod projects;
mod requests;
pub mod reviews;
mod shared;
mod templates;
mod updates;
pub use comments::{DocumentComment, DocumentPassage, DocumentThread, PassageError};
pub use drafts::{
    DocumentDraft, DocumentDraftLocation, DocumentDraftSession, DraftText, ServerDocumentDraft,
};
pub use links::{DocumentLink, link_markdown, linked_markdown, shared_document_id};
pub use pages::{DocumentHomeRef, DocumentPage, DocumentPosition};
pub use projects::{
    DocumentType, DocumentTypeRow, DocumentTypes, NewProjectDocument, ProjectDocument,
    ProjectDocuments, TypeChange,
};
pub use requests::{DocumentRefusal, DocumentWriteError};
pub use shared::{
    ArchiveChildren, CoreDocument, DocumentAncestor, DocumentEdit, DocumentHome, DocumentHomeKind,
    DocumentPerson, DocumentReferenceProject, DocumentReferenceTarget, DocumentRevision,
    DocumentRevisionSummary, DocumentUse, DocumentUses,
};

pub use templates::{DocumentTemplateRow, TemplateHome, TemplateTarget};

pub use updates::{DocumentChanged, DocumentUpdate, DocumentUpdates};

use crate::{
    Backend, Client, Error, PageRequest,
    model::{IssueMedia, Page},
};
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectIssueDocument {
    pub reference: String,
    pub issue_reference: String,
    pub title: String,
    pub revision: u32,
    pub archived_at: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
}

/// Whether the configured tracker understands numbered document references.
pub fn supports_references() -> bool {
    crate::has_backend() && crate::backend() == Backend::Subspace
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentSummary {
    pub id: String,
    pub title: String,
    pub reference: Option<String>,
    #[serde(alias = "revisionNumber")]
    pub revision: u32,
    #[serde(rename = "type", alias = "systemTypeName")]
    pub kind: Option<String>,
    #[serde(default)]
    pub archived: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentContent {
    pub issue_id: Option<String>,
    pub title: String,
    #[serde(alias = "body")]
    pub content: String,
    #[serde(alias = "number", alias = "revisionNumber")]
    pub revision: u32,
}

pub struct DocumentRead {
    pub document: DocumentContent,
    pub screenshots: Result<Vec<IssueMedia>, Error>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DocumentTarget {
    Reference(DocumentLink),
    Issue { issue: String, document: String },
    Project { project: String, document: String },
}

// qual:allow(coupling, oi) reason: "The document reads use the existing scoped Client transport and provider selection."
impl Client {
    pub fn issue_documents(
        &self,
        issue: &str,
        cursor: Option<&str>,
    ) -> Result<Page<DocumentSummary>, Error> {
        self.read_documents(requests::Request {
            path: vec!["issues", issue, "issue-documents"],
            query: cursor
                .map(|cursor| ("cursor".into(), cursor.into()))
                .into_iter()
                .collect(),
            ..Default::default()
        })
    }

    pub fn read_document(&self, target: &DocumentTarget) -> Result<DocumentContent, Error> {
        self.current()?;
        let content = match target {
            DocumentTarget::Reference(link) if self.service() == Backend::Subspace => {
                let mut path = vec!["documents", link.identifier.as_str()];
                let number = link.revision.map(|number| number.to_string());
                if let Some(number) = &number {
                    path.extend(["revisions", number]);
                }
                self.get(&path, &[])?
            }
            DocumentTarget::Issue { issue, document } => {
                self.read_documents(requests::Request {
                    path: vec!["issues", issue, "issue-documents", document],
                    ..Default::default()
                })?
            }
            DocumentTarget::Project { project, document } => {
                self.read_documents(requests::Request {
                    path: vec!["documents", document],
                    project: Some(project),
                    ..Default::default()
                })?
            }
            DocumentTarget::Reference(_) => return Err(Error::NotFound),
        };
        self.current()?;
        Ok(content)
    }

    pub(crate) fn document_images(
        &self,
        target: &DocumentTarget,
        document: &DocumentContent,
    ) -> Result<Vec<IssueMedia>, Error> {
        let DocumentTarget::Reference(link) = target else {
            return Ok(vec![]);
        };
        let mut wanted = links::managed_image_ids(&document.content);
        if wanted.is_empty() {
            return Ok(vec![]);
        }
        let issue_id = match &document.issue_id {
            Some(id) => Some(id.clone()),
            None if link.revision.is_some() => {
                let latest: DocumentContent = self.get(&["documents", &link.identifier], &[])?;
                latest.issue_id
            }
            None => None,
        };
        let Some(issue) = issue_id else {
            return Ok(vec![]);
        };
        let mut images = Vec::new();
        let mut request = PageRequest::default();
        let mut cursors = HashSet::new();
        while !wanted.is_empty() {
            self.current()?;
            let page = self.issue_images(&issue, &request)?;
            images.extend(
                page.items
                    .into_iter()
                    .filter(|item| item.issue_id == issue && wanted.remove(item.id.as_str()))
                    .map(|item| item.descriptor()),
            );
            let Some(cursor) = page
                .next_cursor
                .filter(|cursor| cursors.insert(cursor.clone()))
            else {
                break;
            };
            request.cursor = Some(cursor);
        }
        self.current()?;
        Ok(images)
    }
}
