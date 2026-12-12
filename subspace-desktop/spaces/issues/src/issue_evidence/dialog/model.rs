use gpui_kit::{
    AnyWindowHandle, App, AppContext as _, Context, Entity, FocusHandle, SharedString, Window,
    base::input::{InputBaseState, InputModeKind},
    component::input::{InputState, TextareaState},
};
use subspace_api_client::issue_evidence::{
    IssueEvidence, IssueEvidenceChanges, IssueEvidenceFields,
};

use super::IssueEvidenceScreenshot;
use crate::Issues;

pub(in crate::issue_evidence) struct IssueEvidenceDialog {
    pub(in crate::issue_evidence) form: IssueEvidenceForm,
    pub(in crate::issue_evidence) focus: FocusHandle,
    pub(in crate::issue_evidence) opener: FocusHandle,
    pub(in crate::issue_evidence) phase: Submission,
    pub(in crate::issue_evidence) notice: Option<String>,
    window: AnyWindowHandle,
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
    displayed_basis: [Option<SharedString>; 4],
    pub(in crate::issue_evidence) screenshots: Vec<IssueEvidenceScreenshot>,
    pub(in crate::issue_evidence) preparing: bool,
    pub(in crate::issue_evidence) refusal: Option<String>,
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
        self.phase != Submission::Ready || self.form.draft().is_some_and(|draft| draft.preparing)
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
        let title = input(entry.map_or("", |row| &row.title));
        let pull_request = input(
            entry
                .and_then(|row| row.pull_request_url.as_deref())
                .unwrap_or_default(),
        );
        let commit = input(
            entry
                .and_then(|row| row.commit_sha.as_deref())
                .unwrap_or_default(),
        );
        let displayed_basis = [
            title.read(cx).value(),
            note.read(cx).value(),
            pull_request.read(cx).value(),
            commit.read(cx).value(),
        ]
        .map(Some);
        Self {
            title,
            note,
            pull_request,
            commit,
            displayed_basis,
            screenshots: Vec::new(),
            preparing: false,
            refusal: None,
        }
    }

    fn refresh_untouched(
        &mut self,
        basis: &IssueEvidenceFields,
        latest: &IssueEvidenceFields,
        window: &mut Window,
        cx: &mut Context<Issues>,
    ) {
        let [title, note, pull_request, commit] = &mut self.displayed_basis;
        let [old_title, old_note, old_pr, old_commit] = stored_values(basis);
        let [new_title, new_note, new_pr, new_commit] = stored_values(latest);
        refresh_field(&self.title, title, (old_title, new_title), window, cx);
        refresh_field(&self.note, note, (old_note, new_note), window, cx);
        refresh_field(
            &self.pull_request,
            pull_request,
            (old_pr, new_pr),
            window,
            cx,
        );
        refresh_field(&self.commit, commit, (old_commit, new_commit), window, cx);
    }

    pub(in crate::issue_evidence) fn values(&self, cx: &App) -> [SharedString; 4] {
        [
            self.title.read(cx).value(),
            self.note.read(cx).value(),
            self.pull_request.read(cx).value(),
            self.commit.read(cx).value(),
        ]
    }

    pub(in crate::issue_evidence) fn changes(
        &self,
        basis: &IssueEvidenceFields,
        cx: &App,
    ) -> Result<IssueEvidenceChanges, &'static str> {
        let values = self.values(cx);
        // A single-line input can normalise a stored value when displaying it.
        let [title, note, pull_request, commit] = std::array::from_fn(|index| {
            let value = &values[index];
            (self.displayed_basis[index].as_ref() != Some(value)).then_some(value.as_ref())
        });
        basis.edited(title, note, pull_request, commit)
    }
}

fn stored_values(basis: &IssueEvidenceFields) -> [&str; 4] {
    [
        basis.title(),
        basis.note().unwrap_or_default(),
        basis.pull_request_url().unwrap_or_default(),
        basis.commit_sha().unwrap_or_default(),
    ]
}

fn refresh_field<M: InputModeKind>(
    field: &Entity<InputBaseState<M>>,
    displayed: &mut Option<SharedString>,
    (before, after): (&str, &str),
    window: &mut Window,
    cx: &mut App,
) {
    if before == after {
        return;
    }
    if displayed.as_ref() == Some(&field.read(cx).value()) {
        field.update(cx, |input, cx| input.set_value(after, window, cx));
        *displayed = Some(field.read(cx).value());
    } else {
        *displayed = None;
    }
}
