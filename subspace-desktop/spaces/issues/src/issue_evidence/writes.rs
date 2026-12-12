mod submit;

use gpui_kit::{Context, FocusHandle, Window};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use subspace_api_client::{
    hub::{Hub, ScopeGeneration},
    issue_evidence::IssueEvidence,
};

use super::{
    Endpoint, Entry, EvidenceNotice,
    dialog::{IssueEvidenceDialog, IssueEvidenceDraft, IssueEvidenceForm, Submission},
    screenshots::IssueEvidenceUploads,
};
use crate::Issues;

pub(super) struct IssueEvidenceWrites {
    pub(super) dialog: Option<IssueEvidenceDialog>,
    pub(super) add_focus: FocusHandle,
    pub(super) uploads: IssueEvidenceUploads,
    available: bool,
    visit: Arc<AtomicBool>,
}

impl IssueEvidenceWrites {
    pub(super) fn new<T>(cx: &mut Context<T>) -> Self {
        Self {
            dialog: None,
            add_focus: cx.focus_handle().tab_stop(true),
            uploads: IssueEvidenceUploads::default(),
            available: true,
            visit: Arc::new(AtomicBool::new(true)),
        }
    }

    pub(super) fn leave_issue(&mut self) {
        self.dialog = None;
        self.visit.store(false, Ordering::Release);
        self.visit = Arc::new(AtomicBool::new(true));
        self.uploads.pause();
    }

    pub(super) fn reset(&mut self) {
        self.leave_issue();
        self.uploads = IssueEvidenceUploads::default();
        self.available = true;
    }

    pub(super) fn follow_entries(&mut self, issue: &str, entries: &[IssueEvidence]) -> bool {
        let uploads_changed = self.uploads.follow_entries(issue, entries);
        let Some(dialog) = self
            .dialog
            .as_mut()
            .filter(|dialog| dialog.phase != Submission::Saving)
        else {
            return uploads_changed;
        };
        let Some(entry) = dialog.form.entry() else {
            return uploads_changed;
        };
        let Some(current) = entries.iter().find(|row| row.id == entry) else {
            dialog.phase = Submission::Unavailable;
            dialog.notice = Some("This evidence entry is no longer available.".into());
            return true;
        };
        if !current.can_edit {
            dialog.phase = Submission::Unavailable;
            dialog.notice = Some("You no longer have permission to change this evidence.".into());
            return true;
        }
        if let Submission::Conflict(version) = dialog.phase
            && current.version > version
        {
            dialog.version = Some(current.version);
            dialog.phase = Submission::Ready;
            dialog.notice =
                Some("This evidence changed. Review your changes and try again.".into());
            return true;
        }
        uploads_changed
    }
}

pub(super) struct IssueEvidenceScope {
    pub(super) hub: Hub,
    pub(super) issue: String,
    generation: ScopeGeneration,
    epoch: u64,
    visit: Arc<AtomicBool>,
}

impl IssueEvidenceScope {
    pub(super) fn active(&self) -> bool {
        let snapshot = self.hub.snapshot();
        self.visit.load(Ordering::Acquire)
            && !self.hub.account_changed()
            && snapshot.generation() == self.generation
            && snapshot.scope_epoch() == self.epoch
            && !super::access_lost(&snapshot)
            && snapshot
                .issue()
                .and_then(|issue| issue.detail())
                .is_some_and(|detail| detail.fields.id == self.issue)
    }
}

// qual:allow(coupling, oi) reason: "The issue evidence handlers coordinate the modal, scoped API writes and retained evidence rows."
impl Issues {
    pub(crate) fn issue_evidence_dialog_open(&self) -> bool {
        self.issue_evidence.writes.dialog.is_some()
    }

    fn issue_evidence_write_available(&self) -> bool {
        self.issue_evidence.cache.endpoint == Endpoint::Supported
            && self.issue_evidence.writes.available
            && self.issue_view.issue_evidence.notice != EvidenceNotice::Missing
            && self.can_edit_retained_issue()
    }

    pub(super) fn can_add_issue_evidence(&self) -> bool {
        self.issue_evidence_write_available() && self.issue_evidence_count().is_some()
    }

    pub(super) fn can_edit_issue_evidence(&self, entry: &Entry) -> bool {
        self.issue_evidence_write_available() && entry.data.can_edit
    }

    pub(super) fn issue_evidence_entry(&self, id: &str) -> Option<&Entry> {
        self.issue_evidence_rows()?
            .iter()
            .find(|row| row.data.id == id)
    }

    fn may_open_issue_evidence_dialog(&self) -> bool {
        !self.issue_evidence_dialog_open()
            && !self.media.is_open()
            && self.decision.is_none()
            && self.document.is_none()
            && self.editor.is_none()
            && self.project_move.is_none()
    }

    pub(super) fn open_issue_evidence_editor(
        &mut self,
        id: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.may_open_issue_evidence_dialog() {
            return;
        }
        let entry = id.and_then(|id| self.issue_evidence_entry(id));
        if !match entry {
            Some(entry) => self.can_edit_issue_evidence(entry),
            None => id.is_none() && self.can_add_issue_evidence(),
        } {
            return;
        }
        let opener = entry.map_or_else(
            || self.issue_evidence.writes.add_focus.clone(),
            |entry| entry.edit_focus.clone(),
        );
        let draft = IssueEvidenceDraft::new(entry.map(|row| &row.data), window, cx);
        draft.title.update(cx, |input, cx| input.focus(window, cx));
        self.issue_evidence.writes.dialog = Some(IssueEvidenceDialog::new(
            IssueEvidenceForm::Edit(Box::new(draft)),
            entry.map(|row| row.data.version),
            opener,
            cx,
        ));
        cx.notify();
    }

    pub(super) fn open_issue_evidence_removal(
        &mut self,
        id: &str,
        image: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.may_open_issue_evidence_dialog() {
            return;
        }
        let Some(entry) = self
            .issue_evidence_entry(id)
            .filter(|entry| self.can_edit_issue_evidence(entry))
        else {
            return;
        };
        let (opener, name) = match image {
            Some(id) => {
                let Some(media) = entry.data.media.iter().find(|media| media.id == id) else {
                    return;
                };
                let Some(focus) = entry.image_actions.get(id) else {
                    return;
                };
                (focus.clone(), media.file_name.clone())
            }
            None => (entry.remove_focus.clone(), entry.data.title.clone()),
        };
        let dialog = IssueEvidenceDialog::new(
            IssueEvidenceForm::Remove {
                entry: id.into(),
                image: image.map(str::to_owned),
                name,
            },
            Some(entry.data.version),
            opener,
            cx,
        );
        window.focus(&dialog.focus, cx);
        self.issue_evidence.writes.dialog = Some(dialog);
        cx.notify();
    }

    pub(crate) fn dismiss_issue_evidence_dialog(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(dialog) = &self.issue_evidence.writes.dialog else {
            return false;
        };
        if dialog.phase != Submission::Saving {
            self.close_issue_evidence_dialog(None, window, cx);
        }
        true
    }

    fn close_issue_evidence_dialog(
        &mut self,
        focus: Option<FocusHandle>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(dialog) = self.issue_evidence.writes.dialog.take() {
            window.focus(focus.as_ref().unwrap_or(&dialog.opener), cx);
            cx.notify();
        }
    }

    pub(super) fn issue_evidence_scope(&self) -> Option<IssueEvidenceScope> {
        let key = self.issue_view.issue_evidence.key.as_ref()?;
        let hub = self.hub.clone()?;
        let snapshot = hub.snapshot();
        if hub.account_changed()
            || super::access_lost(&snapshot)
            || snapshot.issue()?.detail()?.fields.id != key.issue
        {
            return None;
        }
        Some(IssueEvidenceScope {
            hub,
            issue: key.issue.clone(),
            generation: snapshot.generation(),
            epoch: snapshot.scope_epoch(),
            visit: self.issue_evidence.writes.visit.clone(),
        })
    }

    pub(super) fn issue_evidence_scope_matches(&self, scope: &IssueEvidenceScope) -> bool {
        self.issue_evidence_scope().is_some_and(|current| {
            current.hub.same(&scope.hub)
                && current.generation == scope.generation
                && current.epoch == scope.epoch
                && current.issue == scope.issue
                && Arc::ptr_eq(&current.visit, &scope.visit)
        })
    }
}
