//! Document reads on the configured service. Issue documents have revisions
//! and are independent of the issue's uploaded files.

mod links;
pub mod previews;
mod projects;
pub use links::{DocumentLink, link_markdown, linked_markdown};
pub use projects::{
    DocumentType, DocumentTypeRow, DocumentTypes, NewProjectDocument, ProjectDocument,
    ProjectDocuments, TypeChange,
};

use crate::{Backend, Client, Error, model::Page};
use serde::Deserialize;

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
pub struct DocumentContent {
    pub title: String,
    #[serde(alias = "body")]
    pub content: String,
    #[serde(alias = "number", alias = "revisionNumber")]
    pub revision: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DocumentTarget {
    Reference(DocumentLink),
    NettIssue { issue: String, document: String },
    Project { project: String, document: String },
}

// qual:allow(coupling, oi) reason: "The document reads use the existing scoped Client transport and provider selection."
impl Client {
    pub fn issue_documents(
        &self,
        issue: &str,
        cursor: Option<&str>,
    ) -> Result<Page<DocumentSummary>, Error> {
        self.current()?;
        let resource = match self.service() {
            Backend::Subspace => "documents",
            Backend::Nett => "issue-documents",
        };
        let query = cursor
            .map(|cursor| ("cursor".to_owned(), cursor.to_owned()))
            .into_iter()
            .collect::<Vec<_>>();
        let page = self.get(&["issues", issue, resource], &query)?;
        self.current()?;
        Ok(page)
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
            DocumentTarget::NettIssue { issue, document } if self.service() == Backend::Nett => {
                self.get(&["issues", issue, "issue-documents", document], &[])?
            }
            DocumentTarget::Project { project, document } => {
                self.project_document(project, document)?
            }
            _ => return Err(Error::NotFound),
        };
        self.current()?;
        Ok(content)
    }

    fn project_document(&self, project: &str, document: &str) -> Result<DocumentContent, Error> {
        match self.service() {
            Backend::Subspace => self.get(&["projects", project, "documents", document], &[]),
            Backend::Nett => self.get(
                &["documents", document],
                &[
                    ("referenceTargetKind".into(), "project".into()),
                    ("referenceTargetId".into(), project.into()),
                ],
            ),
        }
    }
}
