mod intake;
mod request;
use request::{UploadFailure, UploadRequest};
mod view;
pub(super) use view::{draft_rows, upload_rows};

use std::sync::Arc;

use super::{dialog::Submission, writes::Outcome};
use crate::Issues;
use gpui_kit::{AppContext as _, Context};
use subspace_api_client::{
    issue_evidence::{IssueEvidence, IssueEvidenceImage},
    uploads::ImageDeclaration,
};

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
    Failed(UploadFailure),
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

    pub(super) fn drop_issue(&mut self, issue: &str) {
        self.rows.retain(|row| row.issue != issue);
    }

    pub(super) fn pause(&mut self) {
        self.pause_matching(|state| matches!(state, UploadState::Queued | UploadState::Sending));
    }

    pub(super) fn pause_queued(&mut self) {
        self.pause_matching(|state| state == UploadState::Queued);
    }

    fn pause_matching(&mut self, pause: impl Fn(UploadState) -> bool) {
        for row in &mut self.rows {
            if pause(row.state) {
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

    pub(super) fn remove(&mut self, id: u64) {
        self.rows.retain(|row| row.screenshot.id != id);
    }

    fn pending(&self, issue: &str, entry: &str) -> bool {
        self.rows.iter().any(|row| {
            row.issue == issue
                && row.entry == entry
                && matches!(row.state, UploadState::Queued | UploadState::Sending)
        })
    }

    pub(super) fn stopped(&self, issue: &str) -> impl Iterator<Item = (&str, u64, &str)> {
        self.rows
            .iter()
            .filter(move |row| row.issue == issue && row.state.stopped())
            .map(|row| {
                (
                    row.entry.as_str(),
                    row.screenshot.id,
                    row.screenshot.file.declaration.file_name(),
                )
            })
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
        let state = if self.issue_evidence.writes.writes_available() {
            UploadState::Queued
        } else {
            UploadState::Paused
        };
        self.issue_evidence
            .writes
            .uploads
            .rows
            .extend(screenshots.into_iter().map(|screenshot| Upload {
                issue: issue.into(),
                entry: entry.into(),
                screenshot,
                state,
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
        outcome: Outcome<Result<IssueEvidenceImage, UploadFailure>>,
        cx: &mut Context<Self>,
    ) {
        let uploads = &mut self.issue_evidence.writes.uploads;
        let Some(row) = uploads.rows.iter_mut().find(|row| row.screenshot.id == id) else {
            return;
        };
        let issue = row.issue.clone();
        let Outcome::Done(result) = outcome else {
            row.state = UploadState::Paused;
            cx.notify();
            return;
        };
        match result {
            Ok(image) => {
                uploads.remove(id);
                self.apply_issue_evidence_image(entry, image, cx);
            }
            Err(UploadFailure::Unsupported) => {
                row.state = UploadState::Paused;
                self.mark_issue_evidence_writes_unavailable();
            }
            Err(UploadFailure::MissingIssue) => uploads.drop_issue(&issue),
            Err(error) => row.state = UploadState::Failed(error),
        }
        self.send_next_issue_evidence_screenshot(cx);
        if !self.issue_evidence.writes.uploads.pending(&issue, entry) {
            self.refresh_issue_evidence(cx);
        }
        cx.notify();
    }

    pub(super) fn retry_issue_evidence_screenshot(&mut self, id: u64, cx: &mut Context<Self>) {
        let Some(scope) = self.issue_evidence_scope() else {
            return;
        };
        let uploads = &self.issue_evidence.writes.uploads;
        let Some(index) = uploads.rows.iter().position(|row| {
            row.screenshot.id == id && row.issue == scope.issue && row.state.stopped()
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

    pub(super) fn dismiss_issue_evidence_screenshot(&mut self, id: u64, cx: &mut Context<Self>) {
        let Some(key) = &self.issue_view.issue_evidence.key else {
            return;
        };
        let uploads = &mut self.issue_evidence.writes.uploads;
        if uploads
            .stopped(&key.issue)
            .any(|(_, stopped, _)| stopped == id)
        {
            uploads.remove(id);
            cx.notify();
        }
    }
}

impl UploadState {
    fn stopped(self) -> bool {
        matches!(self, Self::Failed(_) | Self::Paused)
    }
}
