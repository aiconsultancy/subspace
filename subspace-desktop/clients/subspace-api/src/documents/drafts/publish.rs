use super::{
    Change, CoreDocument, Delivery, DocumentDraft, DocumentDraftSession, DraftResult,
    remote::{Finish, once_more},
    storage,
};
use crate::documents::{DocumentEdit, DocumentWriteError};

impl DocumentDraftSession {
    /// Publish the supplied text, retaining it if publication cannot be confirmed.
    /// `edit` becomes the retained copy, so it stays usable after a failure.
    /// The screen must lock the editor until this call returns.
    pub fn publish(&self, edit: &mut DocumentDraft) -> DraftResult<u32> {
        self.publish_at_version(edit, None)
    }

    /// The editor supplies the version whose destination the author saw.
    /// A move can change that version without touching the revision number.
    pub fn publish_at_version(
        &self,
        edit: &mut DocumentDraft,
        expected: Option<u32>,
    ) -> DraftResult<u32> {
        self.with_delivery_lock(|| {
            let draft = self.stage_edit(edit, Change::Text)?;
            edit.clone_from(&draft);
            let result = once_more(|| self.publish_staged(&draft, expected));
            match &result {
                Ok(_) => {
                    self.clear_if_current(&draft)?;
                }
                Err(error) => {
                    // Until the person chooses, refreshing must not take the other text.
                    if matches!(error, DocumentWriteError::OtherDraft { .. }) {
                        self.set_delivery(&draft, draft.delivery.clone().pending())?;
                    }
                    // It may have been delivered before the failure.
                    if let Ok(Some(kept)) = self.retained_draft()
                        && kept.generation == draft.generation
                    {
                        *edit = kept;
                    }
                }
            }
            result
        })
    }

    fn publish_staged(&self, draft: &DocumentDraft, expected: Option<u32>) -> DraftResult<u32> {
        let current = self.client.read_core_document(&self.document)?;
        if current.archived_at.is_none()
            && draft.title == current.title
            && draft.content == current.content
        {
            // The previous publication may have succeeded before its reply was lost.
            self.discard_remote(draft)?;
            return Ok(current.revision_number);
        }
        let version = current.version;
        if let Some(error) = revision_error(draft, current, expected) {
            return Err(error);
        }
        let staged = self.sync_draft(draft.clone())?;
        if draft.generation != staged.generation {
            return Err(DocumentWriteError::DraftChanged);
        }
        match &staged.delivery {
            Delivery::Server { token } => {
                let published = self.publish_noted(&staged, || {
                    self.finish_remote(Finish::Publish(expected), token)
                });
                if let Some(state) = self.available(published)? {
                    return Ok(state.latest_revision);
                }
                self.keep_on_device(&staged)?;
            }
            Delivery::Pending { .. } => return Err(DocumentWriteError::DraftChanged),
            Delivery::Device => {}
        }
        self.publish_noted(&staged, || {
            self.publish_device(&staged, version, expected.is_none())
        })
    }

    /// Notes in the draft's file that its text is on its way to be published,
    /// until an answer says that it was not. A lost answer leaves the note.
    fn publish_noted<T>(
        &self,
        draft: &DocumentDraft,
        publish: impl FnOnce() -> DraftResult<T>,
    ) -> DraftResult<T> {
        self.note_publication(draft, true)?;
        let result = publish();
        if result.as_ref().is_err_and(|error| !error.retryable()) {
            self.note_publication(draft, false)?;
        }
        result
    }

    fn note_publication(&self, sent: &DocumentDraft, maybe_published: bool) -> DraftResult<()> {
        self.with_storage_lock(|| match storage::read(&self.file)? {
            Some(mut draft) if draft.generation == sent.generation => {
                draft.maybe_published = maybe_published;
                storage::write(&self.file, &draft)
            }
            _ => Ok(()),
        })
    }

    // qual:allow(iosp) reason: "Retry only a metadata version change, using the current version from that write's conflict."
    fn publish_device(
        &self,
        draft: &DocumentDraft,
        version: u32,
        retry_metadata: bool,
    ) -> DraftResult<u32> {
        let mut edit =
            DocumentEdit::new(version, draft.base_revision, &draft.title, &draft.content);
        loop {
            match self.client.save_document(&self.document, &edit) {
                Err(DocumentWriteError::Conflict { current })
                    if retry_metadata && current.revision_number == edit.base_revision =>
                {
                    edit.version = current.version;
                }
                result => return result.map(|saved| saved.revision_number),
            }
        }
    }
}

pub(super) fn revision_error(
    draft: &DocumentDraft,
    current: CoreDocument,
    expected: Option<u32>,
) -> Option<DocumentWriteError> {
    if current.archived_at.is_some() {
        Some(DocumentWriteError::Archived {
            current: Box::new(current),
        })
    } else if current.revision_number != draft.base_revision
        || expected.is_some_and(|version| version != current.version)
    {
        Some(DocumentWriteError::Conflict {
            current: Box::new(current),
        })
    } else {
        None
    }
}
