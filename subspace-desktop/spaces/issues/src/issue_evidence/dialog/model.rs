use gpui_kit::{
    App, AppContext as _, Context, Entity, FocusHandle, Window,
    component::input::{InputState, TextareaState},
};
use subspace_api_client::issue_evidence::{IssueEvidence, IssueEvidenceFields};

use super::IssueEvidenceScreenshot;
use crate::Issues;

pub(in crate::issue_evidence) struct IssueEvidenceDialog {
    pub(in crate::issue_evidence) form: IssueEvidenceForm,
    pub(in crate::issue_evidence) focus: FocusHandle,
    pub(in crate::issue_evidence) opener: FocusHandle,
    pub(in crate::issue_evidence) phase: Submission,
    pub(in crate::issue_evidence) notice: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::issue_evidence) enum Submission {
    Ready,
    Saving,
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

pub(in crate::issue_evidence) struct IssueEvidenceDraft {
    pub(in crate::issue_evidence) title: Entity<InputState>,
    pub(in crate::issue_evidence) note: Entity<TextareaState>,
    pub(in crate::issue_evidence) pull_request: Entity<InputState>,
    pub(in crate::issue_evidence) commit: Entity<InputState>,
    pub(in crate::issue_evidence) screenshots: Vec<IssueEvidenceScreenshot>,
    pub(in crate::issue_evidence) preparing: bool,
    pub(in crate::issue_evidence) refusal: Option<String>,
}

impl IssueEvidenceDialog {
    pub(in crate::issue_evidence) fn new(
        form: IssueEvidenceForm,
        opener: FocusHandle,
        cx: &mut Context<Issues>,
    ) -> Self {
        Self {
            form,
            focus: cx.focus_handle(),
            opener,
            phase: Submission::Ready,
            notice: None,
        }
    }

    pub(in crate::issue_evidence) fn blocked(&self) -> bool {
        self.phase != Submission::Ready || self.form.draft().is_some_and(|draft| draft.preparing)
    }

    pub(in crate::issue_evidence) fn refresh_conflict(
        &mut self,
        current: &IssueEvidence,
        window: &mut Window,
        cx: &mut Context<Issues>,
    ) -> bool {
        if self.phase != Submission::Conflict {
            return false;
        }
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
            _ => return false,
        }
        self.phase = Submission::Ready;
        self.notice = Some("This evidence changed. Review your changes and try again.".into());
        true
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

impl IssueEvidenceDraft {
    pub(in crate::issue_evidence) fn new(
        entry: Option<&IssueEvidence>,
        window: &mut Window,
        cx: &mut Context<Issues>,
    ) -> Self {
        let note = cx.new(|cx| {
            let mut field = TextareaState::new(window, cx);
            field.set_value(
                entry
                    .and_then(|row| row.note.as_deref())
                    .unwrap_or_default(),
                window,
                cx,
            );
            field
        });
        let mut input = |value: &str| {
            cx.new(|cx| {
                let mut field = InputState::new(window, cx);
                field.set_value(value, window, cx);
                field
            })
        };
        Self {
            title: input(entry.map_or("", |row| &row.title)),
            note,
            pull_request: input(
                entry
                    .and_then(|row| row.pull_request_url.as_deref())
                    .unwrap_or_default(),
            ),
            commit: input(
                entry
                    .and_then(|row| row.commit_sha.as_deref())
                    .unwrap_or_default(),
            ),
            screenshots: Vec::new(),
            preparing: false,
            refusal: None,
        }
    }

    fn refresh_untouched(
        &self,
        basis: &IssueEvidenceFields,
        latest: &IssueEvidenceFields,
        window: &mut Window,
        cx: &mut Context<Issues>,
    ) {
        let mut refresh = |field: &Entity<InputState>, before: &str, after: &str| {
            if before != after && field.read(cx).value().as_ref() == before {
                field.update(cx, |input, cx| input.set_value(after, window, cx));
            }
        };
        refresh(&self.title, basis.title(), latest.title());
        refresh(
            &self.pull_request,
            basis.pull_request_url().unwrap_or_default(),
            latest.pull_request_url().unwrap_or_default(),
        );
        refresh(
            &self.commit,
            basis.commit_sha().unwrap_or_default(),
            latest.commit_sha().unwrap_or_default(),
        );
        let before = basis.note().unwrap_or_default();
        let after = latest.note().unwrap_or_default();
        if before != after && self.note.read(cx).value().as_ref() == before {
            self.note
                .update(cx, |note, cx| note.set_value(after, window, cx));
        }
    }

    pub(in crate::issue_evidence) fn fields(
        &self,
        cx: &App,
    ) -> Result<IssueEvidenceFields, &'static str> {
        IssueEvidenceFields::new(
            &self.title.read(cx).value(),
            &self.note.read(cx).value(),
            &self.pull_request.read(cx).value(),
            &self.commit.read(cx).value(),
        )
    }
}
