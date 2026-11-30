//! Undo the last removal and restore attachments retained on the issue.

use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{AnyElement, Context, Div, IntoElement, ParentElement as _, Styled as _, div};
use subspace_api_client::hub::IssueSnapshot;
use subspace_framework::{
    dashboard::{
        Tokens,
        action::{Intent, action_button},
    },
    lucide::IconName,
};

use crate::Issues;

pub(super) fn section(
    issues: &Issues,
    open: &IssueSnapshot,
    tokens: &Tokens,
    cx: &Context<Issues>,
) -> Option<AnyElement> {
    let files = &open.files().recovery;
    let expanded = issues.media.removed_attachments_open;
    let disabled = files.restoring()
        || open
            .detail()
            .is_none_or(|detail| detail.fields.archived_at.is_some());
    let mut section = v_flex().gap_2().items_start();
    if let Some(id) = files.undo() {
        section = section.child(
            h_flex()
                .gap_2()
                .child(div().text_color(tokens.muted).child("Attachment removed."))
                .child(restore(
                    "attachment-undo",
                    "Undo",
                    id.to_owned(),
                    disabled,
                    cx,
                )),
        );
    }
    if !files.items().is_empty() {
        section = section.child(disclosure(
            files.items().len(),
            files.has_more(),
            expanded,
            cx,
        ));
    }
    if expanded {
        section = section.children(
            files
                .items()
                .iter()
                .map(|file| removed_row(file, disabled, cx)),
        );
    }
    if files.is_failed() || (expanded && files.has_more()) {
        section = section.child(pagination(
            files.is_failed(),
            files.has_more(),
            files.is_loading(),
            cx,
        ));
    }
    (!files.items().is_empty() || files.undo().is_some() || files.is_failed())
        .then(|| section.into_any_element())
}

fn pagination(failed: bool, more: bool, loading: bool, cx: &Context<Issues>) -> Div {
    v_flex()
        .gap_2()
        .items_start()
        .when(failed, |section| {
            section.child("Couldn’t load removed attachments.")
        })
        .child(
            action_button(
                "removed-attachments-more",
                Intent::Quiet,
                Some(if failed {
                    IconName::RotateCw
                } else {
                    IconName::ChevronDown
                }),
                if failed { "Retry" } else { "Load more" },
            )
            .disabled(loading)
            .on_click(cx.listener(move |this, _, _, _| {
                if let Some(hub) = &this.hub {
                    _ = hub.load_removed_attachments(more);
                }
            })),
        )
}

fn disclosure(count: usize, more: bool, expanded: bool, cx: &Context<Issues>) -> impl IntoElement {
    let count = format!(
        "Removed attachments · {count}{}",
        if more { "+" } else { "" }
    );
    let icon = if expanded {
        IconName::ChevronDown
    } else {
        IconName::ChevronRight
    };
    action_button(
        "removed-attachments-toggle",
        Intent::Quiet,
        Some(icon),
        count,
    )
    .on_click(cx.listener(|this, _, _, cx| {
        this.media.removed_attachments_open = !this.media.removed_attachments_open;
        cx.notify();
    }))
}

fn removed_row(
    file: &subspace_api_client::model::IssueMedia,
    disabled: bool,
    cx: &Context<Issues>,
) -> Div {
    h_flex()
        .w_full()
        .min_w_0()
        .gap_2()
        .child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .child(file.file_name.clone()),
        )
        .child(restore(
            format!("attachment-restore:{}", file.media_id),
            "Restore",
            file.media_id.clone(),
            disabled,
            cx,
        ))
}

fn restore(
    key: impl Into<gpui_kit::ElementId>,
    label: &'static str,
    id: String,
    disabled: bool,
    cx: &Context<Issues>,
) -> impl gpui_kit::IntoElement {
    action_button(key, Intent::Quiet, Some(IconName::Undo2), label)
        .disabled(disabled)
        .on_click(cx.listener(move |this, _, _, _| {
            if let Some(hub) = &this.hub {
                hub.restore_attachment(&id);
            }
        }))
}
