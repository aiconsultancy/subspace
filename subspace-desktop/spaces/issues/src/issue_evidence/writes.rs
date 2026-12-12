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
        self.retire_visit();
        self.uploads.pause();
    }

    pub(super) fn issue_missing(&mut self, issue: &str) {
        self.retire_visit();
        self.uploads.drop_issue(issue);
    }

    fn retire_visit(&mut self) {
        self.dialog = None;
        self.visit.store(false, Ordering::Release);
        self.visit = Arc::new(AtomicBool::new(true));
    }

    #[cfg(test)]
    pub(super) fn retire_visit_for_test(&self) {
        self.visit.store(false, Ordering::Release);
    }

    pub(super) fn reset(&mut self) {
        self.leave_issue();
        self.uploads = IssueEvidenceUploads::default();
        self.available = true;
    }

    pub(super) fn awaiting_conflict_refresh(&self) -> bool {
        self.dialog
            .as_ref()
            .is_some_and(|dialog| dialog.phase == Submission::Conflict)
    }

    pub(super) fn writes_available(&self) -> bool {
        self.available
    }

    pub(super) fn follow_entries(&mut self, issue: &str, entries: &[IssueEvidence]) -> bool {
        let uploads_changed = self.uploads.follow_entries(issue, entries);
        let Some(dialog) = self
            .dialog
            .as_mut()
            .filter(|dialog| matches!(dialog.phase, Submission::Ready | Submission::Conflict))
        else {
            return uploads_changed;
        };
        let Some(entry) = dialog.form.entry() else {
            return uploads_changed;
        };
        let Some(current) = entries.iter().find(|row| row.id == entry) else {
            dialog.entry_unavailable();
            return true;
        };
        if !current.can_edit {
            dialog.phase = Submission::Unavailable;
            dialog.notice = Some("You no longer have permission to change this evidence.".into());
            return true;
        }
        uploads_changed
    }
}

pub(super) enum Outcome<T> {
    Inactive,
    Done(T),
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

    // The read commits to the scoped cache without a window. Only the form
    // needs a window, to update its inputs before presenting the new version.
    pub(super) fn refresh_issue_evidence_conflict(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.can_edit_issue() {
            return;
        }
        let state = &mut self.issue_evidence;
        let read = &self.issue_view.issue_evidence;
        if state.pending.is_some() || read.notice != EvidenceNotice::None {
            return;
        }
        let Some(dialog) = state
            .writes
            .dialog
            .as_mut()
            .filter(|dialog| dialog.phase == Submission::Conflict)
        else {
            return;
        };
        let Some(rows) = read
            .key
            .as_ref()
            .and_then(|key| state.cache.rows(&key.issue))
        else {
            return;
        };
        if let Some(current) = rows
            .iter()
            .find(|row| dialog.form.entry() == Some(&row.data.id))
        {
            dialog.refresh_conflict(&current.data, window, cx);
        }
    }

    pub(super) fn open_issue_evidence_editor(
        &mut self,
        id: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.can_open_issue_evidence_dialog() {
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
        let draft = Box::new(draft);
        let form = match entry {
            Some(row) => IssueEvidenceForm::Edit {
                draft,
                entry: row.data.id.clone(),
                basis: (&row.data).into(),
                version: row.data.version,
            },
            None => IssueEvidenceForm::Add(draft),
        };
        self.issue_evidence.writes.dialog =
            Some(IssueEvidenceDialog::new(form, opener, window, cx));
        cx.notify();
    }

    pub(super) fn open_issue_evidence_removal(
        &mut self,
        id: &str,
        image: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.can_open_issue_evidence_dialog() {
            return;
        }
        let Some(entry) = self
            .issue_evidence_entry(id)
            .filter(|entry| self.can_edit_issue_evidence(entry))
        else {
            return;
        };
        let (opener, form) = match image {
            Some(image) => {
                let Some(media) = entry.data.media.iter().find(|media| media.id == image) else {
                    return;
                };
                let Some(focus) = entry.image_actions.get(image) else {
                    return;
                };
                (
                    focus.clone(),
                    IssueEvidenceForm::RemoveImage {
                        entry: id.into(),
                        image: image.into(),
                        name: media.file_name.clone(),
                    },
                )
            }
            None => (
                entry.remove_focus.clone(),
                IssueEvidenceForm::RemoveEntry {
                    entry: id.into(),
                    version: entry.data.version,
                    name: entry.data.title.clone(),
                },
            ),
        };
        let dialog = IssueEvidenceDialog::new(form, opener, window, cx);
        window.focus(&dialog.focus, cx);
        self.issue_evidence.writes.dialog = Some(dialog);
        cx.notify();
    }

    pub(crate) fn dismiss_issue_evidence_dialog(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .is_some_and(|dialog| dialog.phase != Submission::Saving)
        {
            self.close_issue_evidence_dialog(None, window, cx);
        }
    }

    fn close_issue_evidence_dialog(
        &mut self,
        focus: Option<FocusHandle>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(dialog) = self.issue_evidence.writes.dialog.take() {
            let focus = focus.unwrap_or_else(|| self.focus_after_closing(&dialog));
            window.focus(&focus, cx);
            cx.notify();
        }
    }

    fn focus_after_closing(&self, dialog: &IssueEvidenceDialog) -> FocusHandle {
        let unavailable = dialog.phase == Submission::Unavailable;
        match dialog.form.entry() {
            Some(id)
                if unavailable
                    || !self
                        .issue_evidence_entry(id)
                        .is_some_and(|entry| self.can_edit_issue_evidence(entry)) =>
            {
                self.issue_evidence_focus_after_removal(id, None)
            }
            None if unavailable || !self.can_add_issue_evidence() => {
                self.issue_evidence.focus.clone()
            }
            _ => dialog.opener.clone(),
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
