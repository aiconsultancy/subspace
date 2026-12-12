use gpui_kit::{
    App, AppContext as _, Context, Entity, FocusHandle, Window,
    component::input::{InputState, TextareaState},
};
use subspace_api_client::issue_evidence::{IssueEvidence, IssueEvidenceFields};

use super::IssueEvidenceScreenshot;
use crate::Issues;

pub(in crate::issue_evidence) struct IssueEvidenceDialog {
    pub(in crate::issue_evidence) form: IssueEvidenceForm,
    pub(in crate::issue_evidence) version: Option<u32>,
    pub(in crate::issue_evidence) focus: FocusHandle,
    pub(in crate::issue_evidence) opener: FocusHandle,
    pub(in crate::issue_evidence) phase: Submission,
    pub(in crate::issue_evidence) notice: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::issue_evidence) enum Submission {
    Ready,
    Saving,
    Conflict(u32),
    Unavailable,
}

pub(in crate::issue_evidence) enum IssueEvidenceForm {
    Edit(Box<IssueEvidenceDraft>),
    Remove {
        entry: String,
        image: Option<String>,
        name: String,
    },
}

pub(in crate::issue_evidence) struct IssueEvidenceDraft {
    pub(in crate::issue_evidence) basis: Option<Box<IssueEvidence>>,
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
        version: Option<u32>,
        opener: FocusHandle,
        cx: &mut Context<Issues>,
    ) -> Self {
        Self {
            form,
            version,
            focus: cx.focus_handle(),
            opener,
            phase: Submission::Ready,
            notice: None,
        }
    }

    pub(in crate::issue_evidence) fn blocked(&self) -> bool {
        self.phase != Submission::Ready
            || matches!(&self.form, IssueEvidenceForm::Edit(draft) if draft.preparing)
    }
}

impl IssueEvidenceForm {
    pub(in crate::issue_evidence) fn entry(&self) -> Option<&str> {
        match self {
            Self::Edit(draft) => draft.basis.as_ref().map(|entry| entry.id.as_str()),
            Self::Remove { entry, .. } => Some(entry),
        }
    }

    pub(super) fn title(&self) -> String {
        match self {
            Self::Edit(draft) if draft.basis.is_none() => "Add evidence".into(),
            Self::Edit(_) => "Edit evidence".into(),
            Self::Remove { name, .. } => format!("Remove “{name}”?"),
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
            basis: entry.cloned().map(Box::new),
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
