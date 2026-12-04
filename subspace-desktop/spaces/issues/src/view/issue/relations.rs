use super::{
    paging::{self, Rows},
    panel,
};
use crate::{Issues, model::StateKind, view::lanes};
use gpui_kit::component::h_flex;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Context, Div, InteractiveElement as _, IntoElement, ParentElement as _,
    Styled as _, TestSupportExt as _, div,
};
use subspace_api_client::hub::{IssueSnapshot, IssueStatus};
use subspace_api_client::model::{IssueDetail, Relation};
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::workspace;

fn kind(value: &str) -> &str {
    match value {
        "blockedBy" => "Blocked by",
        "blocks" => "Blocks",
        "duplicateOf" => "Duplicate of",
        "duplicatedBy" => "Duplicated by",
        "relatedTo" => "Related to",
        _ => "Related",
    }
}

/// Relations under a quiet caption, one compact row each: the direction in
/// the label column, then the related issue, which opens it.
pub(in crate::view) fn render(
    detail: &IssueDetail,
    open: Option<&IssueSnapshot>,
    tokens: &Tokens,
    cx: &mut Context<Issues>,
) -> AnyElement {
    let page = detail.relations.as_ref();
    let pending = open.is_some_and(IssueSnapshot::relations_loading);
    let failed = open.is_some_and(IssueSnapshot::relations_failed);
    let empty = page.is_some_and(|p| p.items.is_empty());
    let rows = panel::grid()
        .when(empty && !failed, |col| {
            col.child(panel::empty("No relations", tokens))
        })
        .when(page.is_none() && !failed, |col| {
            col.child(panel::empty(
                if pending {
                    "Loading relations…"
                } else {
                    "Relations unavailable"
                },
                tokens,
            ))
        })
        .children(
            page.into_iter()
                .flat_map(|p| &p.items)
                .map(|item| row(item, tokens, cx)),
        )
        .when(
            failed || page.is_some_and(|p| p.next_cursor.is_some()),
            |col| match open {
                Some(open) if *open.status() == IssueStatus::Loaded => {
                    col.child(paging::render(Rows::Relations, open, tokens, cx))
                }
                Some(_) => col,
                None => col.child(panel::empty(
                    "Open the issue to see more relations.",
                    tokens,
                )),
            },
        );
    div()
        .id("issue-relations")
        .test_support()
        .child(workspace::section("Relations", cx).child(rows))
        .into_any_element()
}

fn row(item: &Relation, tokens: &Tokens, cx: &mut Context<Issues>) -> Div {
    let fields = &item.issue.fields;
    let identifier = fields.identifier.clone();
    let direction = kind(&item.kind);
    let (icon, _) = lanes::state_icon(StateKind::parse(&fields.state.kind));
    let button = action_button(
        format!("issue-relation:{}:{}", item.kind, fields.id),
        Intent::Quiet,
        Some(icon),
        format!("{identifier} · {}", fields.title),
    )
    .accessibility_label(format!(
        "{direction}: {identifier}, {}, {}",
        fields.state.name, fields.title
    ))
    .on_click(cx.listener(move |this, _, window, cx| {
        this.focus_list(window, cx);
        this.open_detail(identifier.clone(), cx);
    }));
    h_flex()
        .w_full()
        .min_w_0()
        .gap_3()
        .text_size(tokens.secondary_size())
        .child(panel::label_cell(tokens).child(direction.to_owned()))
        .child(
            h_flex()
                .min_w_0()
                .flex_1()
                .justify_start()
                .child(button.max_w_full()),
        )
}
