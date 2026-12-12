mod intake;
mod view;
pub(super) use view::{draft_rows, upload_rows};

use std::sync::Arc;

use super::{dialog::Submission, writes::IssueEvidenceScope};
use crate::Issues;
use gpui_kit::{AppContext as _, Context};
use subspace_api_client::{
    Error,
    issue_evidence::{
        IssueEvidence, IssueEvidenceImage, IssueEvidenceRead, MAX_ISSUE_EVIDENCE_IMAGES,
    },
    uploads::ImageDeclaration,
};

const UNSUPPORTED: Error = Error::UnexpectedStatus(501);
const AT_CAPACITY: Error = Error::UnexpectedStatus(409);

pub(super) struct IssueEvidenceScreenshot {
    id: u64,
    file: Arc<PreparedScreenshot>,
}

struct PreparedScreenshot {
    declaration: ImageDeclaration,
    bytes: Arc<[u8]>,
}

#[derive(Default)]
pub(super) struct IssueEvidenceUploads {
    next_id: u64,
    rows: Vec<Upload>,
}

struct Upload {
    issue: String,
    entry: String,
    screenshot: IssueEvidenceScreenshot,
    state: UploadState,
    seen: Option<Vec<String>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum UploadState {
    Queued,
    Sending,
    Failed(Error),
    Paused,
}

impl IssueEvidenceUploads {
    pub(super) fn count(&self, issue: &str, entry: &str) -> usize {
        self.rows
            .iter()
            .filter(|row| row.issue == issue && row.entry == entry)
            .count()
    }

    pub(super) fn sending(&self, issue: &str, entry: &str) -> bool {
        self.rows.iter().any(|row| {
            row.issue == issue && row.entry == entry && row.state == UploadState::Sending
        })
    }

    pub(super) fn drop_entry(&mut self, issue: &str, entry: &str) {
        self.rows
            .retain(|row| row.issue != issue || row.entry != entry);
    }

    pub(super) fn pause(&mut self) {
        for row in &mut self.rows {
            if matches!(row.state, UploadState::Queued | UploadState::Sending) {
                row.state = UploadState::Paused;
            }
        }
    }

    pub(super) fn follow_entries(&mut self, issue: &str, entries: &[IssueEvidence]) -> bool {
        let before = self.rows.len();
        self.rows.retain(|row| {
            row.issue != issue
                || entries
                    .iter()
                    .any(|entry| entry.id == row.entry && entry.can_edit)
        });
        self.rows.len() != before
    }

    fn remove(&mut self, id: u64) {
        self.rows.retain(|row| row.screenshot.id != id);
    }
}

struct UploadRequest {
    file: Arc<PreparedScreenshot>,
    previous_attempt: Option<Vec<String>>,
}

impl UploadRequest {
    fn send(
        &self,
        scope: &IssueEvidenceScope,
        entry_id: &str,
    ) -> Result<IssueEvidenceImage, Error> {
        scope.hub.call(|client| {
            if let Some(seen) = &self.previous_attempt {
                let read = client.issue_evidence(&scope.issue, || scope.active())?;
                if let Some(image) = self.find_previous(read, entry_id, seen)? {
                    return Ok(image);
                }
            }
            if !scope.active() {
                return Err(Error::NotFound);
            }
            client.upload_issue_evidence_image(
                &scope.issue,
                entry_id,
                &self.file.declaration,
                &self.file.bytes,
            )
        })
    }

    fn begin(row: &mut Upload, images: Vec<String>) -> Self {
        let request = Self {
            file: row.screenshot.file.clone(),
            previous_attempt: row.seen.clone(),
        };
        row.seen.get_or_insert(images);
        row.state = UploadState::Sending;
        request
    }

    fn find_previous(
        &self,
        read: IssueEvidenceRead,
        entry_id: &str,
        seen: &[String],
    ) -> Result<Option<IssueEvidenceImage>, Error> {
        let entries = match read {
            IssueEvidenceRead::Entries(entries) => entries,
            IssueEvidenceRead::Unsupported => return Err(UNSUPPORTED),
            _ => return Err(Error::NotFound),
        };
        let entry = entries
            .into_iter()
            .find(|row| row.id == entry_id)
            .ok_or(Error::NotFound)?;
        if !entry.can_edit {
            return Err(Error::Forbidden);
        }
        let count = entry.media.len();
        let image = entry
            .media
            .into_iter()
            .find(|image| !seen.contains(&image.id) && image.matches(&self.file.declaration));
        if image.is_none() && count >= MAX_ISSUE_EVIDENCE_IMAGES {
            return Err(AT_CAPACITY);
        }
        Ok(image)
    }
}

// qual:allow(coupling, oi) reason: "Screenshot intake and upload completion connect the modal, preview cache and scoped evidence client."
impl Issues {
    pub(super) fn queue_issue_evidence_screenshots(
        &mut self,
        issue: &str,
        entry: &str,
        screenshots: Vec<IssueEvidenceScreenshot>,
        cx: &mut Context<Self>,
    ) {
        self.issue_evidence
            .writes
            .uploads
            .rows
            .extend(screenshots.into_iter().map(|screenshot| Upload {
                issue: issue.into(),
                entry: entry.into(),
                screenshot,
                state: UploadState::Queued,
                seen: None,
            }));
        self.send_next_issue_evidence_screenshot(cx);
    }

    pub(super) fn send_next_issue_evidence_screenshot(&mut self, cx: &mut Context<Self>) {
        let Some(scope) = self.issue_evidence_scope() else {
            return;
        };
        let rows = &self.issue_evidence.writes.uploads.rows;
        if rows
            .iter()
            .any(|row| row.issue == scope.issue && row.state == UploadState::Sending)
        {
            return;
        }
        let saving_entry = self
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .filter(|dialog| dialog.phase == Submission::Saving)
            .and_then(|dialog| dialog.form.entry());
        let Some(index) = rows.iter().position(|row| {
            row.issue == scope.issue
                && row.state == UploadState::Queued
                && saving_entry != Some(row.entry.as_str())
        }) else {
            return;
        };
        let row = &rows[index];
        let Some(entry) = self.issue_evidence_entry(&row.entry) else {
            return;
        };
        if !self.can_edit_issue_evidence(entry) {
            return;
        }
        let images = entry
            .data
            .media
            .iter()
            .map(|image| image.id.clone())
            .collect();
        let row = &mut self.issue_evidence.writes.uploads.rows[index];
        let id = row.screenshot.id;
        let entry = row.entry.clone();
        let request = UploadRequest::begin(row, images);
        cx.spawn(async move |this, cx| {
            let (scope, entry, result) = cx
                .background_spawn(async move {
                    let result = request.send(&scope, &entry);
                    (scope, entry, result)
                })
                .await;
            _ = this.update(cx, |this, cx| {
                if this.issue_evidence_scope_matches(&scope) {
                    this.finish_issue_evidence_screenshot(id, &entry, result, cx);
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn finish_issue_evidence_screenshot(
        &mut self,
        id: u64,
        entry: &str,
        result: Result<IssueEvidenceImage, Error>,
        cx: &mut Context<Self>,
    ) {
        let uploads = &mut self.issue_evidence.writes.uploads;
        let Some(row) = uploads.rows.iter_mut().find(|row| row.screenshot.id == id) else {
            return;
        };
        match result {
            Ok(image) => {
                uploads.remove(id);
                self.apply_issue_evidence_image(entry, image, cx);
            }
            Err(Error::UnexpectedStatus(405 | 501)) => {
                self.mark_issue_evidence_writes_unavailable()
            }
            Err(error) => row.state = UploadState::Failed(error),
        }
        self.send_next_issue_evidence_screenshot(cx);
        self.refresh_issue_evidence(cx);
        cx.notify();
    }

    pub(super) fn retry_issue_evidence_screenshot(&mut self, id: u64, cx: &mut Context<Self>) {
        let Some(scope) = self.issue_evidence_scope() else {
            return;
        };
        let uploads = &self.issue_evidence.writes.uploads;
        let Some(index) = uploads.rows.iter().position(|row| {
            row.screenshot.id == id && row.issue == scope.issue && row.state.failed()
        }) else {
            return;
        };
        let row = &uploads.rows[index];
        if !self
            .issue_evidence_entry(&row.entry)
            .is_some_and(|entry| self.can_edit_issue_evidence(entry))
        {
            return;
        }
        self.issue_evidence.writes.uploads.rows[index].state = UploadState::Queued;
        self.send_next_issue_evidence_screenshot(cx);
        cx.notify();
    }
}

impl UploadState {
    fn failed(self) -> bool {
        matches!(self, Self::Failed(_) | Self::Paused)
    }
}
