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

use super::{APPROVAL_HELP, Approvals, DESIGN_HELP, Kind, MAX_REVIEWERS, Row};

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
                        kind.approver
                            .as_ref()
                            .filter(|_| self.approval_enabled(&kind.id))
                            .map(|picker| {
                                fields::form_field(
                                    "Approver",
                                    anchored::select(picker)
                                        .with_size(Size::Medium)
                                        .accessibility_label(format!("Approver for {}", kind.label))
                                        .disabled(self.busy),
                                )
                            }),
                    )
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
    fn heading(
        &self,
        index: usize,
        kind: &Kind,
        tokens: &Tokens,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let id = kind.id.clone();
        let design = id == "design";
        let on = self.approval_enabled(&id);
        let tooltip = if design { DESIGN_HELP } else { APPROVAL_HELP };
        let switch = toggle::switch(format!("human-approval:{id}"), cx)
            .checked(on)
            .disabled(self.busy)
            .accessibility_label(format!("Require human approval for {}", kind.label))
            .on_click(cx.listener(move |this, enabled: &bool, _, cx| {
                if design {
                    this.design = *enabled;
                } else if *enabled {
                    this.required.insert(id.clone());
                } else {
                    this.required.remove(&id);
                }
                cx.notify();
            }));
        let add = kind.models.as_ref().map(|rows| {
            action_button(
                ("add-reviewer", index),
                Intent::Neutral,
                Some(IconName::Plus),
                "Add model",
            )
            .disabled(self.busy || rows.len() >= MAX_REVIEWERS)
            .on_click(cx.listener(move |this, _, window, cx| this.add_row(index, window, cx)))
        });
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
                        .disabled(self.busy),
                )),
            )
            .child(
                div().flex_1().min_w_0().child(fields::form_field(
                    "Minimum reasoning",
                    anchored::select(&row.reasoning)
                        .with_size(Size::Medium)
                        .accessibility_label("Minimum reasoning")
                        .disabled(self.busy),
                )),
            )
            .child(
                action_button(
                    ("remove-reviewer", serial),
                    Intent::Quiet,
                    Some(IconName::X),
                    "Remove",
                )
                .disabled(self.busy)
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(rows) = &mut this.kinds[index].models {
                        rows.retain(|row| row.serial != serial);
                    }
                    cx.notify();
                })),
            )
    }
}
