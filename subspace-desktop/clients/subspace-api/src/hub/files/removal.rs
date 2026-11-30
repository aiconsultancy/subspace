//! Removing a standalone attachment at the version listed.
use crate::hub::{Hub, lock};
use crate::model::IssueMedia;
use crate::uploads::{AttachmentProtocol, UploadError};
use std::sync::Arc;

impl Hub {
    pub fn remove_attachment(&self, media_id: &str) {
        self.remove_or_delete_attachment(media_id, false);
    }

    /// The explicit permanent action for servers without attachment recovery.
    pub fn delete_legacy_attachment(&self, media_id: &str) {
        self.remove_or_delete_attachment(media_id, true);
    }

    fn remove_or_delete_attachment(&self, media_id: &str, permanent: bool) {
        let mut state = lock(&self.0.state);
        let generation = state.snapshot.generation;
        let revision = state.issue_revision;
        let issue = match state.snapshot.issue.as_ref() {
            Some(issue) if !permanent || issue.files.recovery.legacy_removal_only() => issue,
            _ => return,
        };
        let Some(media) = issue
            .files
            .items
            .iter()
            .find(|m| m.media_id == media_id && m.can_remove_attachment())
        else {
            return;
        };
        if state.comment_holds_attachment(media) {
            return;
        }
        let media = media.clone();
        let Some(issue) = state.snapshot.issue.as_mut() else {
            return;
        };
        if !issue.files.removing.insert(media.media_id.clone()) {
            return;
        }
        issue.files.notice = None;
        let identifier = issue.identifier.clone();
        state.changed();
        let shared = Arc::clone(&self.0);
        std::thread::spawn(move || {
            let result = if permanent {
                shared.client.delete_media(&media)
            } else {
                shared.client.remove_issue_attachment(&media)
            };
            let mut state = lock(&shared.state);
            if !state.issue_current(generation, revision) {
                return;
            }
            let Some(issue) = state
                .snapshot
                .issue
                .as_mut()
                .filter(|issue| issue.identifier == identifier)
            else {
                return;
            };
            if apply_result(
                &mut issue.files,
                &media,
                result,
                shared.client.attachment_protocol(),
            ) {
                super::reload_files(&shared, &mut state);
            }
            state.changed();
        });
    }
}

/// Records the outcome and returns whether to read the list again.
fn apply_result(
    files: &mut super::FilesSnapshot,
    media: &IssueMedia,
    result: Result<(), UploadError>,
    protocol: AttachmentProtocol,
) -> bool {
    let id = &media.media_id;
    files.removing.remove(id);
    match result {
        Ok(()) => {
            files.items.retain(|row| &row.media_id != id);
            files.recovery.removed(media);
            // Supersede any page already fetching: its older snapshot could
            // otherwise put the deleted row back after the local removal.
            true
        }
        Err(UploadError::Checking | UploadError::Unclear { .. }) => {
            files.notice = Some("Couldn’t confirm removal. The attachments were read again.");
            files.recovery.refresh();
            true
        }
        Err(UploadError::Refused { status: 409, .. }) => {
            files.notice = Some(protocol.conflict_notice());
            true
        }
        Err(_) => {
            files.notice = Some("Couldn't remove the attachment. Try again.");
            false
        }
    }
}
