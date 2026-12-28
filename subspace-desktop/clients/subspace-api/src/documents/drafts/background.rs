//! Goes on delivering a draft that no editor is open for.

use super::{DocumentDraft, DocumentDraftLocation, DocumentDraftSession, DraftResult, storage};
use crate::live::Backoff;

impl DocumentDraftSession {
    /// Deliver `left` in the background until the service has it or refuses
    /// it. For an editor that goes while its draft is pending: while it is
    /// open, it delivers with `read`. This ends as soon as the draft is
    /// changed, because then it has an editor again.
    pub fn deliver_in_background(&self, left: DocumentDraft) {
        let session = self.clone();
        let deliver = move || {
            let mut backoff = Backoff::default();
            let waits = || session.with_delivery_lock(|| session.deliver_left(&left));
            while waits().unwrap_or(false) {
                std::thread::sleep(backoff.next(rand::random()));
            }
        };
        let thread = std::thread::Builder::new().name("document-draft".into());
        // Without a thread, the draft is delivered when its document opens.
        let _ = thread.spawn(deliver);
    }

    /// Whether `left` still waits to be delivered.
    fn deliver_left(&self, left: &DocumentDraft) -> DraftResult<bool> {
        let pending = storage::read(&self.file)?.filter(|draft| {
            draft.generation == left.generation
                && draft.location() == DocumentDraftLocation::Pending
        });
        match pending.map(|draft| self.sync_draft(draft)).transpose() {
            Err(error) if error.retryable() => Ok(true),
            result => result.map(|_| false),
        }
    }
}
