//! Changing an accepted or rejected decision's answer: another option,
//! the other outcome, or back to proposed, always with a reason. A document
//! or design approval moves only between approved and changes requested,
//! or back to proposed.

use gpui_kit::component::input::TextareaState;
use gpui_kit::component::select::SelectEvent;
use gpui_kit::component::v_flex;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, App, Context, Entity, Focusable as _, IntoElement as _, ParentElement as _,
    Styled as _, Subscription, Window, div,
};
use subspace_api_client::decision_writes::{AnswerChange, AnswerTarget};
use subspace_api_client::model::{
    DecisionChoices, DecisionDetail, DecisionOptionNotes, DecisionStatus,
};

use super::job::Problem;
use super::picker::Picker;
use super::{Mode, Target};
use crate::Decisions;

/// One answer the decision can change to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct AnswerChoice {
    pub(super) label: String,
    pub(super) key: String,
    pub(super) target: AnswerTarget,
    pub(super) notes: Option<DecisionOptionNotes>,
}

impl AnswerChoice {
    fn new(label: impl Into<String>, key: impl Into<String>, target: AnswerTarget) -> Self {
        Self {
            label: label.into(),
            key: key.into(),
            target,
            notes: None,
        }
    }
}

/// The answers `detail` can change to, leaving out the one it has: each
/// other option (or Accept without options), Reject, then Reopen. An
/// approval offers Request changes once approved, or Approve once changes
/// were requested, then Reopen.
pub(super) fn answer_choices(detail: &DecisionDetail) -> Vec<AnswerChoice> {
    let approval = detail.choices.as_ref().and_then(DecisionChoices::approval);
    let mut choices = match approval {
        Some((_, design)) => vec![approval_choice(
            detail.status == DecisionStatus::Accepted,
            design,
        )],
        None => answers(detail),
    };
    choices.push(AnswerChoice::new(
        "Reopen as proposed",
        "reopen",
        AnswerTarget::Reopen,
    ));
    choices
}

/// An approval's one other answer: Request changes from approved, Approve
/// from changes requested.
fn approval_choice(approved: bool, design: bool) -> AnswerChoice {
    if approved {
        return AnswerChoice::new(
            "Request changes",
            "request-changes",
            AnswerTarget::RequestChanges,
        );
    }
    let (option, label) = if design {
        ("approve-design", "Approve design")
    } else {
        ("approve-document", "Approve document")
    };
    AnswerChoice::new(
        label,
        format!("accept:{option}"),
        AnswerTarget::Accept(Some(option.to_owned())),
    )
}

/// Each other option, or Accept without options, then Reject unless the
/// decision is rejected.
fn answers(detail: &DecisionDetail) -> Vec<AnswerChoice> {
    let accepted = detail.status == DecisionStatus::Accepted;
    let mut answers: Vec<AnswerChoice> = match &detail.choices {
        Some(choices) => choices
            .options
            .iter()
            .filter(|option| !accepted || detail.selected_option_id.as_ref() != Some(&option.id))
            .map(|option| AnswerChoice {
                notes: option.notes,
                ..AnswerChoice::new(
                    format!("Accept “{}”", option.label),
                    format!("accept:{}", option.id),
                    AnswerTarget::Accept(Some(option.id.clone())),
                )
            })
            .collect(),
        None if !accepted => vec![AnswerChoice::new(
            "Accept",
            "accept",
            AnswerTarget::Accept(None),
        )],
        None => Vec::new(),
    };
    if detail.status != DecisionStatus::Rejected {
        answers.push(AnswerChoice::new("Reject", "reject", AnswerTarget::Reject));
    }
    answers
}

/// The dialog's fields, kept through a refused save.
pub(super) struct AnswerForm {
    choices: Vec<AnswerChoice>,
    pub(super) picker: Picker,
    pub(super) reason: Entity<TextareaState>,
    pub(super) notes: Entity<TextareaState>,
    /// What needs to change, for an approval's changes request.
    pub(super) revision: Entity<TextareaState>,
    /// The answer the dialog was opened on: a save over another one asks
    /// for a fresh look.
    status: DecisionStatus,
    option: Option<String>,
    custom_answer: Option<String>,
    _picked: Subscription,
}

impl AnswerForm {
    fn new(detail: &DecisionDetail, window: &mut Window, cx: &mut Context<Decisions>) -> Self {
        let choices = answer_choices(detail);
        let entries = choices
            .iter()
            .map(|choice| (choice.label.clone(), choice.key.clone()))
            .collect();
        let picker = Picker::new(entries, None, window, cx);
        let picked = cx.subscribe_in(&picker.select, window, |_, _, _: &SelectEvent<_>, _, cx| {
            cx.notify()
        });
        Self {
            choices,
            picker,
            reason: super::draft::paragraph("", "Why the answer changes", window, cx),
            notes: super::draft::paragraph("", "Notes for the new answer", window, cx),
            revision: super::draft::paragraph("", "What needs to change", window, cx),
            status: detail.status,
            option: detail.selected_option_id.clone(),
            custom_answer: detail.custom_answer.clone(),
            _picked: picked,
        }
    }

    fn chosen(&self, cx: &App) -> Option<&AnswerChoice> {
        let key = self.picker.value(cx)?;
        self.choices.iter().find(|choice| choice.key == key)
    }

    /// The checked change, or why it cannot be sent.
    pub(super) fn change(&self, cx: &App) -> Result<AnswerChange, Problem> {
        let choice = self.chosen(cx).ok_or(Problem::ChooseAnswer)?;
        let notes = match choice.target {
            AnswerTarget::RequestChanges => &self.revision,
            _ => &self.notes,
        };
        AnswerChange::new(
            choice.target.clone(),
            &notes.read(cx).value(),
            choice.notes,
            &self.reason.read(cx).value(),
        )
        .map_err(Problem::Answer)
    }

    /// Whether `detail` still has the answer the dialog was opened on.
    pub(super) fn still_fits(&self, detail: &DecisionDetail) -> bool {
        detail.status == self.status
            && detail.selected_option_id == self.option
            && detail.custom_answer == self.custom_answer
    }
}

/// The new answer; its notes, or what needs to change, unless it reopens;
/// and the reason.
pub(super) fn render(form: &AnswerForm, title: &str, sending: bool, cx: &App) -> AnyElement {
    let chosen = form.chosen(cx);
    let notes = match chosen.map(|choice| (&choice.target, choice.notes)) {
        Some((AnswerTarget::Reopen, _)) | None => None,
        Some((AnswerTarget::RequestChanges, _)) => {
            Some((&form.revision, "What needs to change (required)"))
        }
        Some((_, Some(DecisionOptionNotes::Required))) => Some((&form.notes, "Notes (required)")),
        Some(_) => Some((&form.notes, "Notes (optional)")),
    };
    v_flex()
        .gap_3()
        .child(div().child(format!(
            "Change the answer to “{title}”? The change and its reason are kept in the decision's history."
        )))
        .child(super::form::select(
            &form.picker,
            "decision-answer-target",
            "New answer",
            sending,
        ))
        .when_some(notes, |fields, (notes, label)| {
            fields.child(super::form::paragraph(notes, label, sending))
        })
        .child(super::form::paragraph(&form.reason, "Reason (required)", sending))
        .into_any_element()
}

// qual:allow(coupling, oi) reason: "Opening the dialog checks the shown decision, the account and the Space's dialog state."
impl Decisions {
    /// Whether the shown decision's answer can be changed from here.
    pub(crate) fn can_change_answer(&self, detail: &DecisionDetail) -> bool {
        super::available()
            && self.session.account.is_some()
            && self.lease.is_some()
            && self.history.snapshot().is_none()
            && matches!(
                detail.status,
                DecisionStatus::Accepted | DecisionStatus::Rejected
            )
            && detail.can_change_answer == Some(true)
            && detail.version.is_some()
    }

    /// Whether a refused save may carry on over `detail`, the current
    /// record: an answer change needs the answer to be changeable still,
    /// other dialogs an editable proposal.
    pub(super) fn may_retarget(&self, mode: &Mode, detail: &DecisionDetail) -> bool {
        match mode {
            Mode::Answer { .. } => self.can_change_answer(detail),
            Mode::Draft { .. } | Mode::Review { .. } => self.can_change(detail),
        }
    }

    /// Opens Change answer on the shown decision at `version`.
    pub(crate) fn change_answer(
        &mut self,
        id: &str,
        version: u32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.follow_account(cx) || self.author.is_some() {
            return;
        }
        let Some(detail) = self
            .current_detail()
            .filter(|detail| detail.id == id && detail.version == Some(version))
            .filter(|detail| self.can_change_answer(detail))
            .cloned()
        else {
            return;
        };
        let form = AnswerForm::new(&detail, window, cx);
        let reason = form.reason.clone();
        let mode = Mode::Answer {
            // The approval rule an answered decision shows is the one it
            // was first answered under, so none is sent: the API checks the
            // current approval itself.
            target: Target {
                id: detail.id.clone(),
                version,
                document_approval: false,
                rule_version: None,
            },
            title: detail.title.clone(),
            form: Box::new(form),
        };
        self.open_author(mode, window.focused(cx), window, cx);
        reason.read(cx).focus_handle(cx).focus(window, cx);
    }
}
