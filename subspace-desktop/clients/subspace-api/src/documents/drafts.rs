//! Private drafts with an owner-only outbox. Only draft delivery is retried.
mod background;
mod delivery;
mod publish;
mod remote;
mod server_draft;
mod storage;

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use subspace_framework::core::state;
use uuid::Uuid;

use self::delivery::Delivery;
use super::{CoreDocument, DocumentHomeKind, DocumentWriteError};
use crate::{Backend, Client, Error};
pub use server_draft::ServerDocumentDraft;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DocumentDraftLocation {
    Device,
    Pending,
    Server,
}

enum Change<'a> {
    Text,
    Rebase(u32),
    Replace(&'a ServerDocumentDraft),
}

/// A title and text the person wrote.
#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct DraftText {
    pub title: String,
    pub content: String,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct DocumentDraft {
    pub title: String,
    pub content: String,
    pub base_revision: u32,
    /// Earlier text of the draft that the person chose other text over, oldest
    /// first. It stays on this computer until they publish or discard. It has no
    /// limit, as it grows only when they choose, or type in two windows at once.
    #[serde(default)]
    pub set_aside: Vec<DraftText>,
    /// Whether this text was sent to be published and no answer has said that
    /// it was not. A newer revision with the same text is then probably its own.
    #[serde(default)]
    maybe_published: bool,
    delivery: Delivery,
    generation: Option<Uuid>,
}

impl std::fmt::Debug for DocumentDraft {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("DocumentDraft([redacted])")
    }
}

impl DocumentDraft {
    /// Begin editing the published text if there is no draft to resume.
    pub fn new(document: &CoreDocument) -> Self {
        Self {
            title: normalise_lines(document.title.trim()),
            content: normalise_lines(&document.content),
            base_revision: document.revision_number,
            set_aside: Vec::new(),
            maybe_published: false,
            delivery: Delivery::Device,
            generation: None,
        }
    }

    /// Whether it is on disk, unlike text the person has yet to change.
    pub fn is_stored(&self) -> bool {
        self.generation.is_some()
    }

    /// Whether a publication of this text went unconfirmed.
    pub fn maybe_published(&self) -> bool {
        self.maybe_published
    }

    pub fn text(&self) -> DraftText {
        DraftText {
            title: self.title.clone(),
            content: self.content.clone(),
        }
    }

    pub fn location(&self) -> DocumentDraftLocation {
        match self.delivery {
            Delivery::Device => DocumentDraftLocation::Device,
            Delivery::Pending { .. } => DocumentDraftLocation::Pending,
            Delivery::Server { .. } => DocumentDraftLocation::Server,
        }
    }
}

fn normalise_lines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// An editor for one document, bound to the verified account and connection.
/// Calls that read or write the service block, like the rest of the client.
#[derive(Clone)]
pub struct DocumentDraftSession {
    client: Client,
    document: String,
    organisation: String,
    project: Option<String>,
    file: PathBuf,
}

type DraftResult<T> = Result<T, DocumentWriteError>;

// qual:allow(coupling, oi) reason: "The draft session binds the existing client and state directory to a verified account."
impl Client {
    /// Open with the current document and, when opened from a project,
    /// its project ID. It hosts the draft unless the home is a project.
    pub fn open_document_draft(
        &self,
        document: &CoreDocument,
        project: Option<&str>,
    ) -> DraftResult<DocumentDraftSession> {
        let directory = state::sibling("document-drafts").ok_or(Error::Unsupported)?;
        self.open_document_draft_at(document, project, directory)
    }

    /// Open with the drafts of this computer in `directory`.
    pub fn open_document_draft_at(
        &self,
        document: &CoreDocument,
        project: Option<&str>,
        directory: PathBuf,
    ) -> DraftResult<DocumentDraftSession> {
        self.current()?;
        if self
            .organisation()
            .is_some_and(|org| org != document.org_id)
        {
            return Err(Error::NotFound.into());
        }
        let me = self.me()?;
        self.current()?;
        let subspace = self.service() == Backend::Subspace;
        if subspace && !me.has_feature("documents") {
            return Err(Error::Unsupported.into());
        }
        // Whoever may edit the document can write in its home, but not always
        // in another project that links to it.
        let home = document
            .home
            .as_ref()
            .filter(|home| home.kind == DocumentHomeKind::Project);
        let project = home.map(|home| home.id.as_str()).or(project);
        let file = storage::file(
            &directory,
            [
                self.api_origin(),
                &document.org_id,
                &me.user_id,
                &document.id,
            ],
        )?;
        Ok(DocumentDraftSession {
            client: self.clone(),
            document: document.id.clone(),
            organisation: document.org_id.clone(),
            project: project.filter(|_| subspace).map(str::to_owned),
            file,
        })
    }
}

impl DocumentDraftSession {
    /// Whether both are for the same person's draft of the same document,
    /// even if they signed in again in between.
    pub fn same_draft(&self, other: &Self) -> bool {
        self.file == other.file
    }

    /// Read the on-device copy immediately, including when delivery is paused.
    pub fn retained_draft(&self) -> DraftResult<Option<DocumentDraft>> {
        self.with_storage_lock(|| storage::read(&self.file))
    }

    /// The draft as it is on this computer now, for an editor that has `draft`.
    /// If it has ended, such as in another window, that is the same text without
    /// a stored draft. Retaining it starts another.
    pub fn follow(&self, draft: &DocumentDraft) -> DraftResult<DocumentDraft> {
        let stored = self.retained_draft()?;
        Ok(stored.unwrap_or_else(|| DocumentDraft {
            delivery: Delivery::Device,
            generation: None,
            ..draft.clone()
        }))
    }

    /// Deliver retained edits, refresh the private draft and surface a refusal.
    pub fn read(&self) -> DraftResult<Option<DocumentDraft>> {
        match self.with_delivery_lock(|| self.refresh()) {
            Err(error) if error.retryable() => Ok(Some(self.retained_draft()?.ok_or(error)?)),
            result => result,
        }
    }

    /// Keep the text on this computer. Use this for typing, and `read` once it
    /// rests to deliver the draft and surface any refusal.
    pub fn retain(&self, edit: &DocumentDraft) -> DraftResult<DocumentDraft> {
        self.stage_edit(edit, Change::Text)
    }

    /// Keep the edited text on the new base. Call `read` next to deliver it.
    pub fn rebase(
        &self,
        edit: &DocumentDraft,
        current: &CoreDocument,
    ) -> DraftResult<DocumentDraft> {
        if current.id != self.document || current.org_id != self.organisation {
            return Err(Error::NotFound.into());
        }
        self.with_delivery_lock(|| self.stage_edit(edit, Change::Rebase(current.revision_number)))
    }

    /// Keep the local edit in place of the server draft the person saw. Call
    /// `read` next to deliver it. If that draft has changed since, it asks again.
    pub fn keep_local(
        &self,
        edit: &DocumentDraft,
        shown: &ServerDocumentDraft,
    ) -> DraftResult<DocumentDraft> {
        self.with_delivery_lock(|| self.stage_edit(edit, Change::Replace(shown)))
    }

    /// Keep the server draft the person saw in place of the local edit.
    pub fn use_other(
        &self,
        edit: &DocumentDraft,
        shown: &ServerDocumentDraft,
    ) -> DraftResult<DocumentDraft> {
        self.with_delivery_lock(|| {
            self.with_storage_lock(|| {
                check_generation(edit, storage::read(&self.file)?.as_ref())?;
                self.store_remote(shown.clone(), None, edit.set_aside.clone())
            })
        })
    }

    /// Every stored change is a new generation, so a copy of the draft from
    /// before it, such as one in another window, can no longer write.
    fn stage_edit(&self, edit: &DocumentDraft, change: Change<'_>) -> DraftResult<DocumentDraft> {
        let title = normalise_lines(edit.title.trim());
        let content = normalise_lines(&edit.content);
        self.with_storage_lock(|| {
            let current = storage::read(&self.file)?;
            if matches!(change, Change::Text)
                && let Some(draft) = current.as_ref()
                && draft.base_revision == edit.base_revision
                && draft.title == title
                && draft.content == content
                && draft.set_aside == edit.set_aside
            {
                return Ok(draft.clone());
            }
            check_generation(edit, current.as_ref())?;
            let delivery = match (&change, current.map(|draft| draft.delivery)) {
                _ if self.project.is_none() => Delivery::Device,
                (_, Some(Delivery::Device)) => Delivery::Device,
                (Change::Replace(shown), _) => Delivery::Pending {
                    token: None,
                    replaces: Some(shown.token.clone()),
                    attempted: None,
                },
                (_, delivery) => delivery.unwrap_or(Delivery::Device).pending(),
            };
            let draft = DocumentDraft {
                title,
                content,
                base_revision: match change {
                    Change::Rebase(base) => base,
                    _ => edit.base_revision,
                },
                set_aside: edit.set_aside.clone(),
                maybe_published: false,
                delivery,
                generation: Some(Uuid::new_v4()),
            };
            storage::write(&self.file, &draft)?;
            Ok(draft)
        })
    }

    /// Clear the local copy, then discard a server draft that belongs to it. If
    /// the service refuses that, the draft stays on both sides. Newer text is
    /// kept, and reported as `DraftChanged`.
    pub fn discard(&self, edit: &DocumentDraft) -> DraftResult<()> {
        self.with_delivery_lock(|| {
            let discarded = self.with_storage_lock(|| {
                let Some(draft) = storage::read(&self.file)? else {
                    return Ok(None);
                };
                check_generation(edit, Some(&draft))?;
                storage::remove(&self.file)?;
                Ok(Some(draft))
            })?;
            let Some(draft) = discarded else {
                return Ok(());
            };
            let result = self.discard_remote(&draft);
            if let Err(DocumentWriteError::Refused(_) | DocumentWriteError::Archived { .. }) =
                result
            {
                self.put_back(&draft)?;
            }
            result
        })
    }

    /// Another window can have started a draft since.
    fn put_back(&self, draft: &DocumentDraft) -> DraftResult<()> {
        self.with_storage_lock(|| match storage::read(&self.file)? {
            Some(_) => Ok(()),
            None => storage::write(&self.file, draft),
        })
    }

    fn clear_if_current(&self, draft: &DocumentDraft) -> DraftResult<()> {
        self.with_storage_lock(|| {
            if storage::read(&self.file)?
                .is_some_and(|current| current.generation == draft.generation)
            {
                storage::remove(&self.file)?;
            }
            Ok(())
        })
    }
}

fn check_generation(edit: &DocumentDraft, current: Option<&DocumentDraft>) -> DraftResult<()> {
    if current.and_then(|draft| draft.generation) != edit.generation {
        return Err(DocumentWriteError::DraftChanged);
    }
    Ok(())
}
