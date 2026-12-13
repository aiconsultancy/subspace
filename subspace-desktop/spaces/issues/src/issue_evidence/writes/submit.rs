mod operation;

use gpui_kit::{AppContext as _, Context, Window};
use operation::{IssueEvidenceWrite, Save};
use subspace_api_client::{
    Error,
    issue_evidence::{EvidenceTarget, EvidenceWriteError, IssueEvidence},
};

use super::{super::dialog::Submission, IssueEvidenceScope, Outcome, focus::RemovalFocus};
use crate::Issues;

// qual:allow(coupling, oi) reason: "Evidence submission applies scoped API replies to the retained issue and dialog."
impl Issues {
    pub(in crate::issue_evidence) fn submit_issue_evidence(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(scope) = self.issue_evidence_scope() else {
            return;
        };
        let Some(dialog) = &self.issue_evidence.writes.dialog else {
            return;
        };
        if dialog.blocked() {
            return;
        }
        let write = self.issue_evidence_write(&scope, dialog, cx);
        let Some(dialog) = &mut self.issue_evidence.writes.dialog else {
            return;
        };
        let write = match write {
            Ok(Save::Send(write)) => write,
            Ok(Save::Unchanged(id)) => {
                self.finish_issue_evidence_save(&scope, &id, window, cx);
                return;
            }
            Err(error) => {
                dialog.notice = Some(error.into());
                cx.notify();
                return;
            }
        };
        let dialog_focus = dialog.focus.clone();
        dialog.phase = Submission::Saving;
        dialog.notice = None;
        cx.spawn_in(window, async move |this, cx| {
            let (scope, write, result) = cx
                .background_spawn(async move {
                    let result = write.send(&scope);
                    (scope, write, result)
                })
                .await;
            _ = this.update_in(cx, |this, window, cx| {
                if this.issue_evidence_scope_matches(&scope)
                    && this
                        .issue_evidence
                        .writes
                        .dialog
                        .as_ref()
                        .is_some_and(|dialog| dialog.focus == dialog_focus)
                {
                    this.finish_issue_evidence_write(&scope, &write, result, window, cx);
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn finish_issue_evidence_write(
        &mut self,
        scope: &IssueEvidenceScope,
        write: &IssueEvidenceWrite,
        outcome: Outcome<Result<IssueEvidence, EvidenceWriteError>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(dialog) = &mut self.issue_evidence.writes.dialog {
            dialog.phase = Submission::Ready;
        }
        let Outcome::Done(result) = outcome else {
            cx.notify();
            return;
        };
        match (write.removal(), result) {
            (Some(target), Ok(saved)) => {
                self.finish_issue_evidence_removal(&scope.issue, target, Some(saved), window, cx);
            }
            (Some(target), Err(error)) if target_missing(target.1, &error) => {
                self.finish_issue_evidence_removal(&scope.issue, target, None, window, cx);
            }
            (None, Ok(saved)) => {
                let id = saved.id.clone();
                self.apply_issue_evidence_entry(&scope.issue, saved, cx);
                self.finish_issue_evidence_save(scope, &id, window, cx);
            }
            (_, Err(error)) => self.issue_evidence_write_failed(&scope.issue, write, error, cx),
        }
        self.send_next_issue_evidence_screenshot(cx);
    }

    fn finish_issue_evidence_save(
        &mut self,
        scope: &IssueEvidenceScope,
        id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let screenshots = self
            .issue_evidence
            .writes
            .dialog
            .as_mut()
            .and_then(|dialog| dialog.form.draft_mut())
            .map(|draft| std::mem::take(&mut draft.screenshots))
            .unwrap_or_default();
        self.close_issue_evidence_dialog(None, window, cx);
        if screenshots.is_empty() {
            self.refresh_issue_evidence(cx);
        } else {
            self.queue_issue_evidence_screenshots(&scope.issue, id, screenshots, cx);
        }
    }

    fn finish_issue_evidence_removal(
        &mut self,
        issue: &str,
        (id, image): (&str, Option<&str>),
        saved: Option<IssueEvidence>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let focus = RemovalFocus::capture(self, id, image);
        match (image, saved) {
            (None, _) => self.drop_issue_evidence_entry(id, cx),
            (Some(_), Some(entry)) => self.apply_issue_evidence_entry(issue, entry, cx),
            (Some(image), None) => self.drop_issue_evidence_image(id, image, cx),
        }
        self.close_issue_evidence_dialog(Some(focus), window, cx);
        self.refresh_issue_evidence(cx);
    }

    fn issue_evidence_write_failed(
        &mut self,
        issue: &str,
        write: &IssueEvidenceWrite,
        error: EvidenceWriteError,
        cx: &mut Context<Self>,
    ) {
        if error == EvidenceWriteError::Missing(EvidenceTarget::Issue) {
            self.remove_issue_evidence(issue, cx);
            return;
        }
        if let IssueEvidenceWrite::Add(attempt, retry) = write {
            let recovery = match error {
                EvidenceWriteError::Removed => Some((
                    Submission::AddAgain(attempt.clone()),
                    "The evidence this request added has since been removed.",
                )),
                _ if *retry || uncertain(&error) => Some((
                    Submission::RetryAdd(attempt.clone()),
                    "This evidence may already be saved",
                )),
                _ => None,
            };
            if let Some((phase, notice)) = recovery
                && let Some(dialog) = &mut self.issue_evidence.writes.dialog
            {
                dialog.phase = phase;
                dialog.notice = Some(notice.into());
                self.refresh_issue_evidence(cx);
                cx.notify();
                return;
            }
        }
        if matches!(
            error,
            EvidenceWriteError::Transport(Error::Unsupported | Error::UnexpectedStatus(404))
        ) || !self.issue_evidence.writes.available
        {
            self.mark_issue_evidence_writes_unavailable();
            cx.notify();
            return;
        }
        self.show_evidence_write_problem(write, &error, cx);
    }

    fn show_evidence_write_problem(
        &mut self,
        write: &IssueEvidenceWrite,
        error: &EvidenceWriteError,
        cx: &mut Context<Self>,
    ) {
        let Some(dialog) = &mut self.issue_evidence.writes.dialog else {
            return;
        };
        let refresh = match (write, error) {
            (IssueEvidenceWrite::Edit(..), EvidenceWriteError::Missing(EvidenceTarget::Entry)) => {
                dialog.entry_unavailable();
                true
            }
            (
                _,
                EvidenceWriteError::Problem {
                    status: 409,
                    current_version: Some(_),
                    ..
                },
            ) if dialog.form.versioned() => {
                dialog.phase = Submission::Conflict;
                dialog.notice = Some("This evidence changed. Loading the latest version…".into());
                true
            }
            (_, error) => {
                dialog.notice = Some(error.to_string());
                false
            }
        };
        if refresh {
            self.refresh_issue_evidence(cx);
        }
        cx.notify();
    }

    pub(in crate::issue_evidence) fn mark_issue_evidence_writes_unavailable(&mut self) {
        self.issue_evidence.writes.available = false;
        self.issue_evidence.writes.uploads.pause_queued();
        if let Some(dialog) = &mut self.issue_evidence.writes.dialog
            && !matches!(
                dialog.phase,
                Submission::Saving | Submission::RetryAdd(_) | Submission::AddAgain(_)
            )
        {
            dialog.phase = Submission::Unavailable;
            dialog.notice = Some("This server does not accept evidence changes.".into());
        }
    }
}

fn target_missing(image: Option<&str>, error: &EvidenceWriteError) -> bool {
    let target = if image.is_some() {
        EvidenceTarget::Image
    } else {
        EvidenceTarget::Entry
    };
    *error == EvidenceWriteError::Missing(target)
}

fn uncertain(error: &EvidenceWriteError) -> bool {
    matches!(
        error,
        EvidenceWriteError::Transport(
            Error::Network | Error::InvalidResponse | Error::UnexpectedStatus(500..=599)
        )
    )
}
