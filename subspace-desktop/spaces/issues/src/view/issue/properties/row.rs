//! Editable inspector rows and their save acknowledgement.
use super::{Fact, panel, value};
use crate::{Issues, editing::EditTarget};
use gpui_kit::component::{Disableable as _, tooltip::Tooltip};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, IntoElement, ParentElement as _, SharedString,
    StatefulInteractiveElement as _,
};
use subspace_api_client::model::IssueDetail;
use subspace_framework::{
    dashboard::{
        Tokens,
        action::{Intent, icon_button},
    },
    lucide::IconName,
};
use subspace_issues_core::properties::ready_for_agents_reason;

pub(super) fn property_row(
    issues: &Issues,
    fact: Fact,
    detail: &IssueDetail,
    tokens: &Tokens,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let unavailable = if fact.label == "Ready for agents" {
        ready_for_agents_reason(
            false,
            detail.fields.assignee.is_some(),
            Some(&detail.fields.state.kind),
        )
    } else {
        None
    };
    let target = issues
        .can_edit_issue()
        .then(|| EditTarget::property(fact.label, detail.fields.kind == "tracker"))
        .flatten()
        .filter(|_| unavailable.is_none());
    let disabled = issues.inline_field_active() && !issues.clean_inline_picker(cx);
    let value = value(&fact, &detail.fields, detail.parent.is_some(), tokens, cx);
    let saved = issues
        .issue_view
        .saved_field
        .as_ref()
        .is_some_and(|field| field.issue == detail.fields.id && field.label == fact.label);
    panel::fact_row(fact.label, fact.value, "property", tokens)
        .when_some(target.filter(|_| !disabled), |row, target| {
            row.on_click(cx.listener(move |this, event, window, cx| {
                if panel::is_single_click(event) {
                    this.edit_issue_field(target, window, cx);
                }
            }))
        })
        .when_some(unavailable, |row, reason| {
            row.tooltip(move |window, cx| Tooltip::new(reason).build(window, cx))
        })
        .child(value)
        .children(target.map(|target| property_edit(fact.label, target, disabled, saved, cx)))
        .into_any_element()
}

fn property_edit(
    label: &'static str,
    target: EditTarget,
    disabled: bool,
    saved: bool,
    cx: &mut Context<Issues>,
) -> impl IntoElement {
    // Quiet until the row is under the pointer or the pencil has keyboard
    // focus; Edit issue… in the toolbar is the path that always shows.
    let icon = if saved {
        IconName::Check
    } else {
        IconName::Pencil
    };
    let edit_label = format!("Edit {}…", label.to_lowercase());
    let button = icon_button(
        SharedString::from(format!("issue-property-edit:{label}")),
        Intent::Quiet,
        icon,
        if saved {
            format!("Saved. {edit_label}")
        } else {
            edit_label
        },
    )
    .compact()
    .disabled(disabled)
    .on_click(cx.listener(move |this, _, window, cx| {
        cx.stop_propagation();
        this.edit_issue_field(target, window, cx);
    }));
    if saved {
        button
    } else {
        panel::quiet_until_hover(button, panel::hover_group("property", label))
    }
}
