use gpui_kit::component::{Disableable as _, Sizable as _, Size, h_flex, v_flex};
use gpui_kit::{
    Context, FontWeight, IntoElement, ParentElement as _, Render, Styled as _, Window, div,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    anchored, feedback,
    fields::{self, InputRole},
    toggle,
};
use subspace_framework::lucide::IconName;

use super::{
    APPROVAL_HELP, Approvals, DESIGN_HELP, Kind, MAX_HUMAN_REVIEWERS, MAX_REVIEWERS, People, Row,
};

impl Render for Approvals {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        if let Some(error) = self.error {
            return v_flex().child(feedback::empty_line(
                &tokens,
                "project-approval-error",
                error,
            ));
        }
        if !self.loaded {
            return v_flex().child(feedback::loading_line(
                &tokens,
                "project-approval-loading",
                "Loading approval settings…",
            ));
        }
        v_flex()
            .gap_3()
            .children(self.approver_error.then(|| {
                feedback::empty_line(
                    &tokens,
                    "project-approver-error",
                    "Could not load eligible approvers. Reopen this project to try again.",
                )
            }))
            .children(self.kinds.iter().enumerate().map(|(index, kind)| {
                v_flex()
                    .gap_2()
                    .border_t_1()
                    .border_color(tokens.line)
                    .pt_2()
                    .child(self.heading(index, kind, &tokens, cx))
                    .children(
                        (kind.id == "design" && !self.nett && !self.uses_legacy_design_switch())
                            .then(|| self.frontend_design_switch(&tokens, cx)),
                    )
                    .children(kind.people.as_ref().and_then(|people| {
                        self.approval_enabled(&kind.id)
                            .then(|| self.people(index, kind, people, cx))
                    }))
                    .children(
                        kind.models
                            .iter()
                            .flatten()
                            .map(|row| self.row(index, row, cx)),
                    )
            }))
    }
}

impl Approvals {
    fn people(
        &self,
        index: usize,
        kind: &Kind,
        people: &People,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let group = people.mode(cx) != "single";
        let disabled = self.busy || !self.can_manage;
        v_flex()
            .gap_2()
            .children(people.mode.as_ref().map(|mode| {
                fields::form_field(
                    "Who must approve",
                    anchored::select(mode)
                        .with_size(Size::Medium)
                        .accessibility_label(format!("Approval rule for {}", kind.label))
                        .disabled(disabled),
                )
            }))
            .children(
                people
                    .voters
                    .iter()
                    .take(if group { people.voters.len() } else { 1 })
                    .map(|(row, picker)| {
                        let row = *row;
                        h_flex()
                            .gap_2()
                            .child(
                                div().flex_1().child(fields::form_field(
                                    "Reviewer",
                                    anchored::select(picker)
                                        .with_size(Size::Medium)
                                        .accessibility_label(format!("Reviewer for {}", kind.label))
                                        .disabled(disabled),
                                )),
                            )
                            .children((group && people.voters.len() > 1).then(|| {
                                action_button(
                                    ("remove-human-reviewer", row),
                                    Intent::Quiet,
                                    Some(IconName::X),
                                    "Remove reviewer",
                                )
                                .disabled(disabled)
                                .on_click(cx.listener(
                                    move |this, _, _, cx| this.remove_human(index, row, cx),
                                ))
                            }))
                    }),
            )
            .children(group.then(|| {
                action_button(
                    ("add-human-reviewer", index),
                    Intent::Neutral,
                    Some(IconName::Plus),
                    "Add reviewer",
                )
                .disabled(disabled || people.voters.len() >= MAX_HUMAN_REVIEWERS)
                .on_click(cx.listener(move |this, _, window, cx| this.add_human(index, window, cx)))
            }))
    }

    fn heading(
        &self,
        index: usize,
        kind: &Kind,
        tokens: &Tokens,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let tooltip = if kind.id == "design" && self.uses_legacy_design_switch() {
            DESIGN_HELP
        } else {
            APPROVAL_HELP
        };
        let switch = self.approval_switch(kind, cx);
        let add = self.add_model_button(index, kind, cx);
        h_flex()
            .flex_wrap()
            .justify_between()
            .gap_2()
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(kind.label.clone()),
            )
            .child(
                h_flex()
                    .gap_2()
                    .child(div().text_color(tokens.muted).child("Human approval"))
                    .child(switch)
                    .child(
                        action_button(
                            ("approval-help", index),
                            Intent::Quiet,
                            Some(IconName::Info),
                            "",
                        )
                        .accessibility_label("How human approval works")
                        .tooltip(tooltip),
                    )
                    .children(add),
            )
    }

    fn uses_legacy_design_switch(&self) -> bool {
        self.original_rules.is_none() && !self.nett
    }

    fn frontend_design_switch(&self, tokens: &Tokens, cx: &Context<Self>) -> impl IntoElement {
        h_flex()
            .flex_wrap()
            .gap_2()
            .child(
                div()
                    .text_color(tokens.muted)
                    .child("Frontend Design approval"),
            )
            .child(self.legacy_switch(cx))
            .child(
                action_button(
                    "frontend-design-approval-help",
                    Intent::Quiet,
                    Some(IconName::Info),
                    "",
                )
                .accessibility_label("How frontend Design approval works")
                .tooltip(DESIGN_HELP),
            )
    }

    fn approval_switch(&self, kind: &Kind, cx: &Context<Self>) -> impl IntoElement {
        let legacy = kind.id == "design" && self.uses_legacy_design_switch();
        let id = kind.id.clone();
        toggle::switch(format!("human-approval:{id}"), cx)
            .checked(if legacy {
                self.design
            } else {
                self.required.contains(&id)
            })
            .disabled(self.busy || !self.can_manage)
            .accessibility_label(format!("Require human approval for {}", kind.label))
            .on_click(cx.listener(move |this, enabled: &bool, _, cx| {
                this.set_human_approval(&id, legacy, *enabled);
                cx.notify();
            }))
    }

    fn legacy_switch(&self, cx: &Context<Self>) -> impl IntoElement {
        toggle::switch("frontend-design-approval", cx)
            .checked(self.design)
            .disabled(self.busy || !self.can_manage)
            .accessibility_label("Require frontend Design approval")
            .on_click(cx.listener(|this, enabled: &bool, _, cx| {
                this.design = *enabled;
                cx.notify();
            }))
    }

    fn set_human_approval(&mut self, kind: &str, legacy: bool, enabled: bool) {
        if legacy {
            self.design = enabled;
        } else if enabled {
            self.required.insert(kind.to_owned());
        } else {
            self.required.remove(kind);
        }
    }

    fn add_model_button(
        &self,
        index: usize,
        kind: &Kind,
        cx: &Context<Self>,
    ) -> Option<impl IntoElement> {
        kind.models.as_ref().map(|rows| {
            action_button(
                ("add-reviewer", index),
                Intent::Neutral,
                Some(IconName::Plus),
                "Add model",
            )
            .disabled(self.busy || !self.can_manage || rows.len() >= MAX_REVIEWERS)
            .on_click(cx.listener(move |this, _, window, cx| this.add_row(index, window, cx)))
        })
    }

    fn row(&self, index: usize, row: &Row, cx: &Context<Self>) -> impl IntoElement {
        let serial = row.serial;
        h_flex()
            .items_end()
            .gap_2()
            .child(
                div().flex_1().min_w_0().child(fields::form_field(
                    "Reviewer model",
                    fields::input(&row.model, InputRole::Configuration, "Reviewer model")
                        .with_size(Size::Medium)
                        .disabled(self.busy || !self.can_manage),
                )),
            )
            .child(
                div().flex_1().min_w_0().child(fields::form_field(
                    "Minimum reasoning",
                    anchored::select(&row.reasoning)
                        .with_size(Size::Medium)
                        .accessibility_label("Minimum reasoning")
                        .disabled(self.busy || !self.can_manage),
                )),
            )
            .child(
                action_button(
                    ("remove-reviewer", serial),
                    Intent::Quiet,
                    Some(IconName::X),
                    "Remove",
                )
                .disabled(self.busy || !self.can_manage)
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(rows) = &mut this.kinds[index].models {
                        rows.retain(|row| row.serial != serial);
                    }
                    cx.notify();
                })),
            )
    }
}
