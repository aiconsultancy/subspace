//! Shared project and initiative document reads and versioned writes.

use serde::Deserialize;
use serde_json::json;
use ureq::http::StatusCode;

use super::{
    DocumentWriteError,
    requests::{Request, WriteMethod},
};
use crate::{Backend, Client, Error, PageRequest, model::Page, transport::PAGE_SIZE};

mod model;
pub use model::{
    ArchiveChildren, CoreDocument, DocumentAncestor, DocumentEdit, DocumentHome, DocumentHomeKind,
    DocumentPerson, DocumentReferenceProject, DocumentReferenceTarget, DocumentRevision,
    DocumentRevisionSummary, DocumentUse, DocumentUses,
};

#[derive(PartialEq, Eq)]
enum ArchiveAction {
    Archive,
    Unarchive,
}

impl ArchiveAction {
    fn path(&self) -> &'static str {
        match self {
            Self::Archive => "archive",
            Self::Unarchive => "unarchive",
        }
    }
}

pub(super) enum ArchivedPolicy {
    Allow,
    Refuse,
}

#[derive(Deserialize)]
struct Saved {
    document: CoreDocument,
}

// qual:allow(coupling, oi) reason: "These calls share the scoped document transport, pagination and write conflict handling."
impl Client {
    pub fn read_core_document(&self, document: &str) -> Result<CoreDocument, Error> {
        self.read_documents(Request {
            path: vec!["documents", document],
            ..Default::default()
        })
    }

    // qual:api — the history panel pages the list.
    pub fn document_revisions(
        &self,
        document: &str,
        page: &PageRequest,
    ) -> Result<Page<DocumentRevisionSummary>, Error> {
        self.read_documents(Request {
            path: vec!["documents", document, "revisions"],
            query: page.parameters(PAGE_SIZE)?,
            ..Default::default()
        })
    }

    // qual:api — the history panel opens a revision.
    pub fn read_document_revision(
        &self,
        document: &str,
        revision: &str,
    ) -> Result<DocumentRevision, Error> {
        self.read_documents(Request {
            path: vec!["documents", document, "revisions", revision],
            ..Default::default()
        })
    }

    // qual:api — the document inspector lists backlinks.
    pub fn document_uses(&self, document: &str, page: &PageRequest) -> Result<DocumentUses, Error> {
        self.read_documents(Request {
            path: vec!["documents", document, "references"],
            query: page.parameters(PAGE_SIZE)?,
            ..Default::default()
        })
    }

    pub(super) fn write_core_document(
        &self,
        request: Request<'_>,
        success: StatusCode,
        method: WriteMethod,
    ) -> Result<CoreDocument, DocumentWriteError> {
        self.write_documents::<Saved>(request, success, method)
            .map(|saved| saved.document)
    }

    pub fn save_document(
        &self,
        document: &str,
        edit: &DocumentEdit<'_>,
    ) -> Result<CoreDocument, DocumentWriteError> {
        let mut body =
            json!({"title": edit.title, "content": edit.content, "version": edit.version});
        if self.service() == Backend::Nett {
            body["baseRevisionNumber"] = json!(edit.base_revision);
        }
        if let Some(type_id) = edit.document_type_id {
            body["documentTypeId"] = json!(type_id);
        }
        let result = self.write_core_document(
            Request {
                path: vec!["documents", document],
                body,
                ..Default::default()
            },
            StatusCode::OK,
            WriteMethod::Put,
        );
        self.resolve_document_conflict(document, edit.version, result, ArchivedPolicy::Refuse)
    }

    // qual:api — the history panel restores the open revision.
    pub fn restore_document_revision(
        &self,
        document: &str,
        revision: &str,
        version: u32,
    ) -> Result<CoreDocument, DocumentWriteError> {
        let result = self.write_core_document(
            Request {
                path: vec!["documents", document, "revisions", revision, "restore"],
                body: json!({"version": version}),
                ..Default::default()
            },
            StatusCode::OK,
            WriteMethod::Post,
        );
        self.resolve_document_conflict(document, version, result, ArchivedPolicy::Refuse)
    }

    /// The archive endpoints take no version. Check the version before
    /// sending the action, but the server cannot reject a concurrent save.
    // qual:api — the document inspector archives the open document.
    pub fn archive_document(
        &self,
        document: &str,
        version: u32,
        children: Option<ArchiveChildren>,
    ) -> Result<CoreDocument, DocumentWriteError> {
        self.set_document_archived(document, version, ArchiveAction::Archive, children)
    }

    // qual:api — the document inspector restores access to editing.
    pub fn unarchive_document(
        &self,
        document: &str,
        version: u32,
    ) -> Result<CoreDocument, DocumentWriteError> {
        self.set_document_archived(document, version, ArchiveAction::Unarchive, None)
    }

    fn set_document_archived(
        &self,
        document: &str,
        version: u32,
        action: ArchiveAction,
        children: Option<ArchiveChildren>,
    ) -> Result<CoreDocument, DocumentWriteError> {
        let current = self.read_core_document(document)?;
        if current.version != version {
            return Err(DocumentWriteError::Conflict {
                current: Box::new(current),
            });
        }
        let query = if let Some(children) = children {
            if !self.supports_document_nesting()? {
                return Err(Error::Unsupported.into());
            }
            let choice = match children {
                ArchiveChildren::MoveUp => "moveUp",
                ArchiveChildren::Archive => "archive",
            };
            vec![("children".into(), choice.into())]
        } else {
            vec![]
        };
        let result = self.write_documents(
            Request {
                path: vec!["documents", document, action.path()],
                query,
                ..Default::default()
            },
            StatusCode::OK,
            WriteMethod::Post,
        );
        let result = match result {
            Err(DocumentWriteError::Refused(refusal))
                if action == ArchiveAction::Archive
                    && refusal.status == StatusCode::CONFLICT
                    && refusal.errors.contains_key("children")
                    && self.supports_document_nesting()? =>
            {
                return Err(DocumentWriteError::ChildrenChoiceRequired(refusal));
            }
            other => other,
        };
        self.resolve_document_conflict(document, version, result, ArchivedPolicy::Allow)
    }

    pub(super) fn resolve_document_conflict<T>(
        &self,
        document: &str,
        version: u32,
        result: Result<T, DocumentWriteError>,
        archived: ArchivedPolicy,
    ) -> Result<T, DocumentWriteError> {
        if result.as_ref().is_err_and(DocumentWriteError::is_conflict) {
            let current = self.read_after_conflict(document);
            self.current()?;
            if let Ok(current) = current {
                let current = Box::new(current);
                if matches!(archived, ArchivedPolicy::Refuse) && current.archived_at.is_some() {
                    return Err(DocumentWriteError::Archived { current });
                }
                if current.version != version {
                    return Err(DocumentWriteError::Conflict { current });
                }
            }
        }
        result
    }

    /// The document as it is after a refused save. A read already on its way
    /// may have left before the change that refused it.
    fn read_after_conflict(&self, document: &str) -> Result<CoreDocument, Error> {
        match self.service() {
            Backend::Subspace => self.read_core_document(document),
            Backend::Nett => self.nett_get_afresh(&["documents", document]),
        }
    }
}
