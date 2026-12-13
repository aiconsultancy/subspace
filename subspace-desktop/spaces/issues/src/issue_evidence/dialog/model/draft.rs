use gpui_kit::{
    App, AppContext as _, Context, Entity, SharedString, Window,
    base::input::{InputBaseState, InputModeKind},
    component::input::{InputState, TextareaState},
};
use subspace_api_client::issue_evidence::{
    IssueEvidence, IssueEvidenceChanges, IssueEvidenceFields,
};

use super::super::IssueEvidenceScreenshot;
use crate::{Issues, issue_evidence::screenshots::ScreenshotPreparation};

pub(in crate::issue_evidence) struct DraftFields<T> {
    pub(in crate::issue_evidence) title: T,
    pub(in crate::issue_evidence) note: T,
    pub(in crate::issue_evidence) pull_request: T,
    pub(in crate::issue_evidence) commit: T,
}

impl<T> DraftFields<T> {
    fn map<U>(self, mut change: impl FnMut(T) -> U) -> DraftFields<U> {
        DraftFields {
            title: change(self.title),
            note: change(self.note),
            pull_request: change(self.pull_request),
            commit: change(self.commit),
        }
    }
}

pub(in crate::issue_evidence) struct IssueEvidenceDraft {
    pub(in crate::issue_evidence) title: Entity<InputState>,
    pub(in crate::issue_evidence) note: Entity<TextareaState>,
    pub(in crate::issue_evidence) pull_request: Entity<InputState>,
    pub(in crate::issue_evidence) commit: Entity<InputState>,
    displayed_basis: DraftFields<Option<SharedString>>,
    pub(in crate::issue_evidence) screenshots: Vec<IssueEvidenceScreenshot>,
    pub(in crate::issue_evidence) preparing: Option<ScreenshotPreparation>,
    pub(in crate::issue_evidence) refusal: Option<String>,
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
        let displayed_basis = DraftFields {
            title: title.read(cx).value(),
            note: note.read(cx).value(),
            pull_request: pull_request.read(cx).value(),
            commit: commit.read(cx).value(),
        }
        .map(Some);
        Self {
            title,
            note,
            pull_request,
            commit,
            displayed_basis,
            screenshots: Vec::new(),
            preparing: None,
            refusal: None,
        }
    }

    pub(super) fn refresh_untouched(
        &mut self,
        basis: &IssueEvidenceFields,
        latest: &IssueEvidenceFields,
        window: &mut Window,
        cx: &mut Context<Issues>,
    ) {
        let DraftFields {
            title,
            note,
            pull_request,
            commit,
        } = &mut self.displayed_basis;
        let old = stored_values(basis);
        let new = stored_values(latest);
        refresh_field(&self.title, title, (old.title, new.title), window, cx);
        refresh_field(&self.note, note, (old.note, new.note), window, cx);
        refresh_field(
            &self.pull_request,
            pull_request,
            (old.pull_request, new.pull_request),
            window,
            cx,
        );
        refresh_field(&self.commit, commit, (old.commit, new.commit), window, cx);
    }

    pub(in crate::issue_evidence) fn values(&self, cx: &App) -> DraftFields<SharedString> {
        DraftFields {
            title: self.title.read(cx).value(),
            note: self.note.read(cx).value(),
            pull_request: self.pull_request.read(cx).value(),
            commit: self.commit.read(cx).value(),
        }
    }

    pub(in crate::issue_evidence) fn changes(
        &self,
        basis: &IssueEvidenceFields,
        cx: &App,
    ) -> Result<IssueEvidenceChanges, &'static str> {
        let values = self.values(cx);
        // A single-line input can normalise a stored value when displaying it.
        let shown = &self.displayed_basis;
        basis.edited(
            changed_value(&values.title, shown.title.as_ref()),
            changed_value(&values.note, shown.note.as_ref()),
            changed_value(&values.pull_request, shown.pull_request.as_ref()),
            changed_value(&values.commit, shown.commit.as_ref()),
        )
    }
}

fn changed_value<'a>(value: &'a SharedString, shown: Option<&SharedString>) -> Option<&'a str> {
    (shown != Some(value)).then_some(value.as_ref())
}

fn stored_values(basis: &IssueEvidenceFields) -> DraftFields<&str> {
    DraftFields {
        title: basis.title(),
        note: basis.note().unwrap_or_default(),
        pull_request: basis.pull_request_url().unwrap_or_default(),
        commit: basis.commit_sha().unwrap_or_default(),
    }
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
