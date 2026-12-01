use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{Context, IntoElement, ParentElement as _, Render, Styled as _, Window, div};
use subspace_api_client::projects::WorkflowChange;
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    anchored, feedback,
    fields::{self, InputRole},
    toggle,
};
use subspace_framework::lucide::IconName;

use super::{KINDS, MAX_WORKFLOW_STATES, StateDraft, Workflow};

impl Render for Workflow {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        v_flex()
            .gap_4()
            .children(
                self.message.as_ref().map(|message| {
                    feedback::empty_line(&tokens, "workflow-message", message.clone())
                }),
            )
            .child(self.estimates(cx))
            .child(self.cycles(cx))
            .child(self.workflow_states(cx))
    }
}

impl Workflow {
    fn estimates(&self, cx: &Context<Self>) -> impl IntoElement {
        let disabled = self.disabled();
        let mut section = v_flex().gap_2().child(fields::form_field(
            "Estimate scale",
            anchored::select(&self.scale).disabled(disabled || self.estimate_preview.is_some()),
        ));
        if let Some((scale, count)) = &self.estimate_preview {
            let scale = scale.clone();
            section = section
                .child(format!("{count} estimated issues checked for remapping."))
                .child(
                    h_flex()
                        .gap_2()
                        .child(
                            action_button(
                                "apply-estimate-scale",
                                Intent::Primary,
                                None,
                                "Save estimate scale",
                            )
                            .disabled(disabled)
                            .on_click(cx.listener(
                                move |this, _, window, cx| {
                                    this.save(WorkflowChange::Estimates(scale.clone()), window, cx)
                                },
                            )),
                        )
                        .child(
                            action_button("cancel-estimate-scale", Intent::Quiet, None, "Cancel")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.estimate_preview = None;
                                    cx.notify();
                                })),
                        ),
                );
        } else {
            section = section.child(
                action_button(
                    "preview-estimate-scale",
                    Intent::Neutral,
                    None,
                    "Preview estimate scale",
                )
                .disabled(disabled)
                .on_click(cx.listener(|this, _, window, cx| this.preview_estimates(window, cx))),
            );
        }
        section
    }

    fn cycles(&self, cx: &Context<Self>) -> impl IntoElement {
        let disabled = self.disabled();
        let toggle = |id, current, action: fn(&mut Self, bool)| {
            toggle::switch(id, cx)
                .checked(current)
                .disabled(disabled)
                .on_click(cx.listener(move |this, value: &bool, _, cx| {
                    action(this, *value);
                    cx.notify();
                }))
        };
        v_flex()
            .gap_2()
            .child(toggle::toggle_row(
                "Enable cycles",
                toggle(
                    "enable-project-cycles",
                    self.cycles.enabled,
                    |this, value| this.cycles.enabled = value,
                ),
            ))
            .child(
                h_flex()
                    .gap_2()
                    .child(fields::form_field(
                        "Length in weeks",
                        anchored::select(&self.cycles.weeks).disabled(disabled),
                    ))
                    .child(fields::form_field(
                        "Start day",
                        anchored::select(&self.cycles.day).disabled(disabled),
                    ))
                    .child(fields::form_field(
                        "Cycles ahead",
                        anchored::select(&self.cycles.ahead).disabled(disabled),
                    )),
            )
            .child(toggle::toggle_row(
                "Carry unfinished issues into the next cycle",
                toggle("carry-project-cycles", self.cycles.carry, |this, value| {
                    this.cycles.carry = value
                }),
            ))
            .child(
                action_button(
                    "save-cycle-settings",
                    Intent::Neutral,
                    None,
                    "Save cycle settings",
                )
                .disabled(disabled)
                .on_click(cx.listener(|this, _, window, cx| {
                    if let Some(cycles) = this.cycles.value(cx) {
                        this.save(WorkflowChange::Cycles(cycles), window, cx);
                    }
                })),
            )
    }

    fn workflow_states(&self, cx: &Context<Self>) -> impl IntoElement {
        let disabled = self.disabled();
        v_flex()
            .gap_2()
            .child("Issue statuses")
            .children(
                self.states
                    .iter()
                    .flatten()
                    .map(|row| self.status_row(row, cx)),
            )
            .child(
                h_flex()
                    .gap_2()
                    .child(anchored::select(&self.kind).disabled(disabled))
                    .child(
                        action_button(
                            "project-add-status",
                            Intent::Neutral,
                            Some(IconName::Plus),
                            "Add status",
                        )
                        .disabled(
                            disabled
                                || self
                                    .states
                                    .as_ref()
                                    .is_none_or(|rows| rows.len() >= MAX_WORKFLOW_STATES),
                        )
                        .on_click(cx.listener(|this, _, window, cx| this.add_status(window, cx))),
                    ),
            )
            .child(
                action_button(
                    "project-save-statuses",
                    Intent::Neutral,
                    None,
                    "Save issue statuses",
                )
                .disabled(disabled || self.states.is_none())
                .on_click(cx.listener(|this, _, window, cx| this.save_states(window, cx))),
            )
    }

    fn status_row(&self, row: &StateDraft, cx: &Context<Self>) -> impl IntoElement {
        let serial = row.serial;
        let label = KINDS
            .iter()
            .find(|(kind, _)| *kind == row.kind)
            .map_or("Status", |(_, label)| *label);
        let is_default = self.initial == Some(serial);
        h_flex()
            .gap_2()
            .child(
                div().min_w_0().flex_1().child(
                    fields::input(
                        &row.name,
                        InputRole::Configuration,
                        format!("{label} status name"),
                    )
                    .disabled(self.disabled()),
                ),
            )
            .child(div().child(label))
            .children(is_default.then(|| div().child("Default")))
            .children(
                (!is_default && matches!(row.kind.as_str(), "triage" | "backlog" | "unstarted"))
                    .then(|| {
                        action_button(
                            ("set-default-status", serial),
                            Intent::Quiet,
                            None,
                            "Make default",
                        )
                        .disabled(self.disabled())
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.initial = Some(serial);
                            cx.notify();
                        }))
                    }),
            )
            .children(row.id.is_none().then(|| {
                action_button(
                    ("remove-new-status", serial),
                    Intent::Quiet,
                    Some(IconName::X),
                    "Remove",
                )
                .disabled(self.disabled())
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(states) = &mut this.states {
                        states.retain(|row| row.serial != serial);
                    }
                    if this.initial == Some(serial) {
                        this.initial = None;
                    }
                    cx.notify();
                }))
            }))
    }
}
