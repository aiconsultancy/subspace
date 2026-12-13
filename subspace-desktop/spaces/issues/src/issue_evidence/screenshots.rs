mod intake;
mod queue;
pub(super) use queue::IssueEvidenceUploads;
use queue::{Availability, Upload, UploadState};
mod request;
use request::{UploadFailure, UploadRequest};
use subspace_api_client::issue_evidence::IssueEvidenceUpload;
mod view;
pub(super) use view::{draft_rows, upload_rows};

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use super::{dialog::Submission, writes::Outcome};
use crate::Issues;
use gpui_kit::{AppContext as _, Context};
use subspace_api_client::uploads::ImageDeclaration;

pub(super) struct IssueEvidenceScreenshot {
    id: u64,
    file: Arc<PreparedScreenshot>,
}

pub(super) struct ScreenshotPreparation(Arc<AtomicBool>);

impl Drop for ScreenshotPreparation {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct PreparedScreenshot {
    declaration: ImageDeclaration,
    bytes: Arc<[u8]>,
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
        let Some(scope) = self
            .issue_evidence_scope()
            .filter(|scope| scope.issue == issue)
        else {
            return;
        };
        let availability = Availability::for_entry(self.issue_evidence_entry(entry));
        if !availability.visible() {
            return;
        }
        let mut state = if self.issue_evidence_write_available() {
            UploadState::Queued
        } else {
            UploadState::Paused
        };
        state.follow_availability(availability);
        self.issue_evidence
            .writes
            .uploads
            .enqueue(&scope, entry, screenshots, state);
        self.send_next_issue_evidence_screenshot(cx);
    }

    pub(super) fn send_next_issue_evidence_screenshot(&mut self, cx: &mut Context<Self>) {
        let Some(scope) = self.issue_evidence_scope() else {
            return;
        };
        let Some(index) = self.next_screenshot_upload(&scope.issue) else {
            return;
        };
        let Some((entry, request)) = self
            .issue_evidence
            .writes
            .uploads
            .start(&scope.issue, index)
        else {
            return;
        };
        cx.spawn(async move |this, cx| {
            let (scope, result) = cx
                .background_spawn(async move {
                    let result = request.send(&scope, &entry);
                    (scope, result)
                })
                .await;
            _ = this.update(cx, |this, cx| {
                this.finish_issue_evidence_screenshot(&scope, result, cx);
                this.send_next_issue_evidence_screenshot(cx);
            });
        })
        .detach();
        cx.notify();
    }

    fn next_screenshot_upload(&self, issue: &str) -> Option<usize> {
        let rows = self.issue_evidence.writes.uploads.waiting(issue);
        if self.issue_evidence.writes.uploads.is_running(issue) {
            return None;
        }
        let saving_entry = self
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .filter(|dialog| matches!(dialog.phase, Submission::Saving))
            .and_then(|dialog| dialog.form.entry());
        rows.iter().enumerate().find_map(|(index, row)| {
            (row.state == UploadState::Queued
                && saving_entry != Some(row.entry.as_str())
                && self
                    .issue_evidence_entry(&row.entry)
                    .is_some_and(|entry| self.can_edit_issue_evidence(entry)))
            .then_some(index)
        })
    }

    fn finish_issue_evidence_screenshot(
        &mut self,
        scope: &super::writes::IssueEvidenceScope,
        outcome: Outcome<Result<IssueEvidenceUpload, UploadFailure>>,
        cx: &mut Context<Self>,
    ) {
        let Some(running) = self
            .issue_evidence
            .writes
            .uploads
            .take_running(&scope.issue)
        else {
            return;
        };
        let current = self
            .hub
            .as_ref()
            .is_some_and(|hub| hub.same(&scope.hub) && scope.retained(&hub.snapshot()));
        let entry = running.job.entry.clone();
        let stopped = if current {
            self.settle_screenshot_result(scope, &entry, running.visible(), outcome, cx)
        } else {
            None
        };
        self.issue_evidence
            .writes
            .uploads
            .settle(&scope.issue, running, stopped);
        if current
            && self.issue_view.issue_evidence.notice != super::EvidenceNotice::Missing
            && self
                .issue_view
                .issue_evidence
                .key
                .as_ref()
                .is_some_and(|key| key.issue == scope.issue)
            && !self
                .issue_evidence
                .writes
                .uploads
                .pending(&scope.issue, &entry)
        {
            self.refresh_issue_evidence(cx);
        }
        cx.notify();
    }

    fn settle_screenshot_result(
        &mut self,
        scope: &super::writes::IssueEvidenceScope,
        entry: &str,
        visible: bool,
        outcome: Outcome<Result<IssueEvidenceUpload, UploadFailure>>,
        cx: &mut Context<Self>,
    ) -> Option<UploadState> {
        match outcome {
            Outcome::Done(Err(UploadFailure::MissingIssue)) => {
                self.remove_issue_evidence(&scope.issue, cx);
                None
            }
            _ if !visible => None,
            Outcome::Done(Ok(upload)) => {
                self.apply_issue_evidence_upload(&scope.issue, entry, upload, cx);
                None
            }
            Outcome::Done(Err(UploadFailure::Unsupported)) => {
                self.mark_issue_evidence_writes_unavailable();
                Some(UploadState::Paused)
            }
            Outcome::Done(Err(error)) => Some(UploadState::Failed(error)),
            Outcome::Inactive => Some(UploadState::Paused),
        }
    }

    pub(super) fn retry_issue_evidence_screenshot(&mut self, id: u64, cx: &mut Context<Self>) {
        let Some(scope) = self.issue_evidence_scope() else {
            return;
        };
        let uploads = &self.issue_evidence.writes.uploads;
        let rows = uploads.waiting(&scope.issue);
        let Some(index) = rows
            .iter()
            .position(|row| row.screenshot.id == id && row.state.retryable())
        else {
            return;
        };
        let row = &rows[index];
        if !self
            .issue_evidence_entry(&row.entry)
            .is_some_and(|entry| self.can_edit_issue_evidence(entry))
        {
            return;
        }
        self.issue_evidence
            .writes
            .uploads
            .requeue(&scope.issue, index);
        self.send_next_issue_evidence_screenshot(cx);
        cx.notify();
    }

    pub(super) fn dismiss_issue_evidence_screenshot(&mut self, id: u64, cx: &mut Context<Self>) {
        let Some(key) = &self.issue_view.issue_evidence.key else {
            return;
        };
        let uploads = &mut self.issue_evidence.writes.uploads;
        if uploads.dismiss(&key.issue, id) {
            cx.notify();
        }
    }
}
