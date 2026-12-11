//! Creating and reviewing proposed decisions in the standalone Space.

mod answer;
mod current;
mod draft;
mod entry;
mod evidence;
mod form;
mod job;
mod picker;
mod review;
mod submission;
mod suggestions;
pub(crate) mod view;

#[cfg(test)]
mod tests;

use gpui_kit::component::input::TextareaState;
use gpui_kit::{App, Entity, FocusHandle, KeyBinding, Task, actions};
use subspace_api_client::Backend;
use subspace_api_client::decision_writes::DecisionReview;
use subspace_api_client::model::DecisionDetail;

use crate::load::Lease;
use draft::Draft;
pub(crate) use entry::active;
use job::{Fields, Job, Problem, Target};

#[cfg(test)]
pub(crate) type TestWriter =
    std::sync::Arc<dyn Fn(Job) -> Result<DecisionDetail, Problem> + Send + Sync>;

actions!(decisions_author, [CancelDecisionDialog]);
const CONTEXT: &str = "DecisionDialog";

pub(crate) fn bind_keys(cx: &mut App) {
    cx.bind_keys([KeyBinding::new(
        "escape",
        CancelDecisionDialog,
        Some(CONTEXT),
    )]);
    suggestions::bind_keys(cx);
}

enum Mode {
    Draft {
        draft: Box<Draft>,
        target: Option<Target>,
    },
    Review {
        target: Target,
        title: String,
        review: DecisionReview,
    },
    /// Change answer on an accepted or rejected decision.
    Answer {
        target: Target,
        title: String,
        form: Box<answer::AnswerForm>,
    },
}

enum Phase {
    Ready,
    Sending,
    Failed(Problem),
    ReadingCurrent,
    Current(Box<DecisionDetail>),
    ReadFailed,
    Unconfirmed,
}

pub(crate) struct Editor {
    mode: Mode,
    response: Option<Entity<TextareaState>>,
    assignee: Option<picker::Picker>,
    phase: Phase,
    lease: Lease,
    focus: FocusHandle,
    previous_focus: Option<FocusHandle>,
    task: Option<Task<()>>,
}

impl Editor {
    /// Whether `detail`, the current record after a refused save, moved
    /// what the dialog was opened on, so the person must look at the
    /// decision again: a proposal's options, or the answer being changed.
    fn moved_on(&self, detail: &DecisionDetail) -> bool {
        match &self.mode {
            Mode::Review { .. } => detail.choices.is_some(),
            Mode::Answer { form, .. } => !form.still_fits(detail),
            Mode::Draft { .. } => false,
        }
    }

    fn target(&self) -> Option<&Target> {
        match &self.mode {
            Mode::Draft { target, .. } => target.as_ref(),
            Mode::Review { target, .. } | Mode::Answer { target, .. } => Some(target),
        }
    }

    fn job(&self, cx: &App) -> Result<Job, Problem> {
        let (draft, target) = match &self.mode {
            Mode::Draft { draft, target } => (draft, target),
            Mode::Review { target, review, .. } => {
                return Ok(Job::Review {
                    target: target.clone(),
                    review: self.review(review, cx)?,
                });
            }
            Mode::Answer { target, form, .. } => {
                return Ok(Job::Answer {
                    target: target.clone(),
                    change: form.change(cx)?,
                });
            }
        };
        let project = draft.project_id(cx).ok_or(Problem::ChooseProject)?;
        let (changes, issues) = draft.changes(cx);
        let fields = Box::new(Fields { changes, issues });
        match target {
            Some(target) if fields.changed() => Ok(Job::Edit {
                target: target.clone(),
                project,
                fields,
            }),
            Some(_) => Err(Problem::Empty),
            None => Ok(Job::Create {
                project,
                fields,
                attribution: draft
                    .evidence
                    .as_ref()
                    .map(|evidence| evidence.attribution(cx))
                    .transpose()
                    .map_err(Problem::Write)?
                    .flatten(),
            }),
        }
    }
}

pub(crate) fn available() -> bool {
    subspace_api_client::has_backend() && subspace_api_client::backend() == Backend::Subspace
}
