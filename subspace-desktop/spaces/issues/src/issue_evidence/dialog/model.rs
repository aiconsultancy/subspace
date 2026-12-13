mod draft;
pub(in crate::issue_evidence) use draft::IssueEvidenceDraft;

use std::sync::Arc;

use super::super::writes::AddAttempt;
use gpui_kit::{AnyWindowHandle, App, Context, FocusHandle, Window};
use subspace_api_client::issue_evidence::{IssueEvidence, IssueEvidenceFields};

use crate::Issues;

pub(in crate::issue_evidence) struct IssueEvidenceDialog {
    pub(in crate::issue_evidence) form: IssueEvidenceForm,
    pub(in crate::issue_evidence) focus: FocusHandle,
    pub(in crate::issue_evidence) opener: FocusHandle,
    pub(in crate::issue_evidence) phase: Submission,
    pub(in crate::issue_evidence) notice: Option<String>,
    window: AnyWindowHandle,
}

pub(in crate::issue_evidence) enum Submission {
    Ready,
    Saving,
    RetryAdd(Arc<AddAttempt>),
    AddAgain(Arc<AddAttempt>),
    Conflict,
    Unavailable,
}

pub(in crate::issue_evidence) enum IssueEvidenceForm {
    Add(Box<IssueEvidenceDraft>),
    Edit {
        draft: Box<IssueEvidenceDraft>,
        entry: String,
        basis: IssueEvidenceFields,
        version: u32,
    },
    RemoveEntry {
        entry: String,
        version: u32,
        name: String,
    },
    RemoveImage {
        entry: String,
        image: String,
        name: String,
    },
}

impl IssueEvidenceDialog {
    pub(in crate::issue_evidence) fn entry_unavailable(&mut self) {
        self.phase = Submission::Unavailable;
        self.notice = Some("This evidence entry is no longer available.".into());
    }

    pub(in crate::issue_evidence) fn new(
        form: IssueEvidenceForm,
        opener: FocusHandle,
        window: &Window,
        cx: &mut Context<Issues>,
    ) -> Self {
        Self {
            form,
            focus: cx.focus_handle(),
            opener,
            phase: Submission::Ready,
            notice: None,
            window: window.window_handle(),
        }
    }

    pub(in crate::issue_evidence) fn restore_focus_after_navigation(
        &self,
        fallback: FocusHandle,
        cx: &mut App,
    ) {
        let window = self.window;
        let dialog = self.focus.clone();
        cx.defer(move |cx| {
            _ = window.update(cx, |_, window, cx| {
                if dialog.contains_focused(window, cx) || window.focused(cx).is_none() {
                    window.focus(&fallback, cx);
                }
            });
        });
    }

    pub(in crate::issue_evidence) fn blocked(&self) -> bool {
        matches!(
            self.phase,
            Submission::Saving | Submission::Conflict | Submission::Unavailable
        ) || self
            .form
            .draft()
            .is_some_and(|draft| draft.preparing.is_some())
    }

    pub(in crate::issue_evidence) fn fields_locked(&self) -> bool {
        matches!(
            self.phase,
            Submission::Saving
                | Submission::RetryAdd(_)
                | Submission::AddAgain(_)
                | Submission::Unavailable
        )
    }

    pub(in crate::issue_evidence) fn refresh_conflict(
        &mut self,
        current: &IssueEvidence,
        window: &mut Window,
        cx: &mut Context<Issues>,
    ) {
        match &mut self.form {
            IssueEvidenceForm::Edit {
                draft,
                basis,
                version,
                ..
            } if current.version > *version => {
                let latest = IssueEvidenceFields::from(current);
                draft.refresh_untouched(basis, &latest, window, cx);
                *basis = latest;
                *version = current.version;
            }
            IssueEvidenceForm::RemoveEntry { name, version, .. } if current.version > *version => {
                name.clone_from(&current.title);
                *version = current.version;
            }
            _ => return,
        }
        self.phase = Submission::Ready;
        self.notice = Some("This evidence changed. Review your changes and try again.".into());
        cx.notify();
    }
}

impl IssueEvidenceForm {
    pub(in crate::issue_evidence) fn entry(&self) -> Option<&str> {
        match self {
            Self::Add(_) => None,
            Self::Edit { entry, .. }
            | Self::RemoveEntry { entry, .. }
            | Self::RemoveImage { entry, .. } => Some(entry),
        }
    }

    pub(in crate::issue_evidence) fn draft(&self) -> Option<&IssueEvidenceDraft> {
        match self {
            Self::Add(draft) | Self::Edit { draft, .. } => Some(draft),
            _ => None,
        }
    }

    // qual:allow(srp, nms) reason: "The match returns an exclusive borrow of the draft stored in the form."
    pub(in crate::issue_evidence) fn draft_mut(&mut self) -> Option<&mut IssueEvidenceDraft> {
        match self {
            Self::Add(draft) | Self::Edit { draft, .. } => Some(draft),
            _ => None,
        }
    }

    pub(in crate::issue_evidence) fn versioned(&self) -> bool {
        matches!(self, Self::Edit { .. } | Self::RemoveEntry { .. })
    }

    pub(super) fn title(&self) -> String {
        match self {
            Self::Add(_) => "Add evidence".into(),
            Self::Edit { .. } => "Edit evidence".into(),
            Self::RemoveEntry { name, .. } | Self::RemoveImage { name, .. } => {
                format!("Remove “{name}”?")
            }
        }
    }
}
