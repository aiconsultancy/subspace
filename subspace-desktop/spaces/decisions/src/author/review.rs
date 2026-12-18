//! Decision review inputs and assignment management.

use gpui_kit::component::input::TextareaState;
use gpui_kit::{App, AppContext as _, Context, Entity, FocusHandle, Focusable as _, Window};
use subspace_api_client::{decision_writes::DecisionReview, model::DecisionOptionNotes};

use super::{Editor, Mode, Phase, Target, job::Problem};
use crate::Decisions;

impl Editor {
    pub(super) fn review(
        &self,
        review: &DecisionReview,
        cx: &App,
    ) -> Result<DecisionReview, Problem> {
        if matches!(review, DecisionReview::Reassign(_)) && self.assignee.is_none() {
            return Err(Problem::Assignees);
        }
        if let Some(picker) = &self.assignee {
            Ok(DecisionReview::Reassign(
                picker
                    .value(cx)
                    .ok_or(Problem::ChooseAssignee)
                    .map(|id| (!id.is_empty()).then(|| id.to_owned()))?,
            ))
        } else if let Some(input) = &self.response {
            response_with_text(review, &input.read(cx).value())
        } else {
            Ok(review.clone())
        }
    }
}

fn response_with_text(review: &DecisionReview, value: &str) -> Result<DecisionReview, Problem> {
    Ok(match review {
        DecisionReview::Custom(_) => DecisionReview::Custom(
            DecisionReview::answer_notes(
                value,
                subspace_api_client::model::DecisionOptionNotes::Required,
            )
            .ok()
            .flatten()
            .ok_or(Problem::CustomAnswer)?
            .to_owned(),
        ),
        DecisionReview::RequestChanges(_) => DecisionReview::RequestChanges(required_notes(value)?),
        DecisionReview::Withdraw(_) => DecisionReview::Withdraw(required_notes(value)?),
        DecisionReview::Choose { id, label } => DecisionReview::ChooseWithNotes {
            id: id.clone(),
            label: label.clone(),
            mode: DecisionOptionNotes::Optional,
            notes: value.to_owned(),
        },
        DecisionReview::Accept => DecisionReview::AcceptWithComment(value.to_owned()),
        DecisionReview::Reject | DecisionReview::RejectWithComment(_) => {
            DecisionReview::RejectWithComment(value.to_owned())
        }
        _ => review.clone(),
    })
}

fn required_notes(value: &str) -> Result<String, Problem> {
    DecisionReview::valid_revision_notes(value)
        .map(str::to_owned)
        .ok_or(Problem::RevisionNotes)
}

// qual:allow(coupling, oi) reason: "The dialog loads eligible people and binds the result to the current account and editor."
impl Decisions {
    pub(crate) fn manage_decision(
        &mut self,
        id: &str,
        version: u32,
        review: DecisionReview,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.follow_account(cx) || self.author.is_some() {
            return;
        }
        let Some(crate::page::PageState::Loaded(detail)) =
            self.shown_page().map(|page| &page.state)
        else {
            return;
        };
        let permitted = match &review {
            DecisionReview::Withdraw(_) => detail.can_withdraw == Some(true),
            DecisionReview::Reassign(_) => detail.can_reassign == Some(true),
            _ => false,
        };
        if !permitted || detail.id != id || detail.version != Some(version) {
            return;
        }
        let project = detail.project_key.clone();
        let assignment = matches!(&review, DecisionReview::Reassign(_));
        let mode = Mode::Review {
            target: Target {
                id: id.to_owned(),
                version,
                document_approval: false,
                rule_version: None,
            },
            title: detail.title.clone(),
            review,
        };
        self.open_author(mode, window.focused(cx), window, cx);
        if assignment {
            self.load_decision_assignees(project, window, cx);
        }
    }

    fn load_decision_assignees(
        &mut self,
        project: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(editor) = self.author.as_mut() else {
            return;
        };
        let lease = editor.lease.clone();
        let read = cx.background_spawn(async move {
            let client = crate::load::bound_client(Some(&lease)).map_err(|_| ())?;
            let candidates = client.decision_assignees(&project).map_err(|_| ())?;
            if !lease.moved() && !client.account_changed() {
                Ok(candidates)
            } else {
                Err(())
            }
        });
        editor.task = Some(cx.spawn_in(window, async move |this, cx| {
            let candidates = read.await;
            _ = this.update_in(cx, |this, window, cx| {
                let Some(editor) = this.author.as_mut() else {
                    return;
                };
                let Mode::Review {
                    review: DecisionReview::Reassign(selected),
                    ..
                } = &editor.mode
                else {
                    return;
                };
                match candidates {
                    Ok(mut people) => {
                        people.insert(0, ("Open to eligible people".to_owned(), String::new()));
                        editor.assignee = Some(super::picker::Picker::new(
                            people,
                            Some(selected.as_deref().unwrap_or_default()),
                            window,
                            cx,
                        ));
                    }
                    Err(()) => editor.phase = Phase::Failed(super::job::Problem::Assignees),
                }
                cx.notify();
            });
        }));
    }

    pub(super) fn review_field(
        &self,
        mode: &Mode,
        focus: &FocusHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<Entity<TextareaState>> {
        let mut response = None;
        if let Mode::Review { review, target, .. } = &mode {
            let extended = self
                .review_item()
                .is_some_and(|item| item.can_withdraw.is_some());
            match review {
                DecisionReview::Custom(_) => {
                    response = Some(super::draft::paragraph(
                        "",
                        "Write an alternative answer",
                        window,
                        cx,
                    ));
                }
                DecisionReview::RequestChanges(_) => {
                    response = Some(super::draft::paragraph(
                        "",
                        "Describe what needs to change",
                        window,
                        cx,
                    ));
                }
                DecisionReview::Withdraw(_) => {
                    response = Some(super::draft::paragraph(
                        "",
                        "Enter the reason for withdrawal",
                        window,
                        cx,
                    ));
                }
                DecisionReview::Accept | DecisionReview::Reject | DecisionReview::Choose { .. }
                    if extended && target.rule_version.is_none() =>
                {
                    response = Some(super::draft::paragraph(
                        "",
                        "Comment (optional)",
                        window,
                        cx,
                    ));
                }
                DecisionReview::RejectWithComment(comment) if extended => {
                    response = Some(super::draft::paragraph(
                        comment,
                        "Comment (optional)",
                        window,
                        cx,
                    ));
                }
                _ => {}
            }
            if let Some(field) = &response {
                field.read(cx).focus_handle(cx).focus(window, cx);
            } else {
                focus.focus(window, cx);
            }
        }
        response
    }
}
