//! Retry private draft delivery while the account lease is current.

use std::sync::atomic::Ordering;

use super::{DocumentDraftLocation, DocumentDraftSession, DraftResult, storage};
use crate::live::Backoff;

impl DocumentDraftSession {
    fn retry_pending(&self) -> DraftResult<bool> {
        let pending = storage::read(&self.file)?
            .filter(|draft| draft.location() == DocumentDraftLocation::Pending);
        let before = pending.as_ref().and_then(|draft| draft.generation);
        let result = pending.map(|draft| self.sync_draft(draft)).transpose();
        self.with_storage_lock(|| {
            let needed = storage::read(&self.file)?.is_some_and(|draft| {
                draft.location() == DocumentDraftLocation::Pending
                    && (draft.generation != before
                        || !result.as_ref().is_err_and(|error| !error.retryable()))
            });
            if !needed {
                self.retrying.store(false, Ordering::Release);
            }
            Ok(needed)
        })
    }

    #[cfg(any(test, feature = "test-support"))]
    pub(crate) fn without_retry(self) -> Self {
        self.retrying.store(true, Ordering::Release);
        self
    }

    pub(super) fn start_retry(&self) {
        if self.retrying.swap(true, Ordering::AcqRel) {
            return;
        }
        let session = self.clone();
        let thread = std::thread::Builder::new()
            .name("document-draft".into())
            .spawn(move || {
                let mut backoff = Backoff::default();
                loop {
                    std::thread::sleep(backoff.next(rand::random()));
                    match session.with_delivery_lock(|| session.retry_pending()) {
                        Ok(true) => {}
                        Ok(false) => break,
                        Err(_) => {
                            session.retrying.store(false, Ordering::Release);
                            break;
                        }
                    }
                }
            });
        if thread.is_err() {
            self.retrying.store(false, Ordering::Release);
        }
    }
}
