//! Floating `gpui-flow` action toolbar rendered above the selected node.

use std::sync::Arc;

use gpui_flow::FlowNode;
use gpui_kit::component::h_flex;
use gpui_kit::{
    AnyElement, App, ClickEvent, IntoElement as _, ParentElement as _, SharedString, Styled as _,
    WeakEntity, div,
};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::lucide::IconName;

use crate::SessionFlow;
use crate::records::SessionRecord;
use crate::theme;

pub(crate) fn render_node_toolbar(
    node: &FlowNode,
    weak: &WeakEntity<SessionFlow>,
    cx: &App,
) -> AnyElement {
    let tokens = theme::flow_tokens(cx);
    let Some((session, already_root, sidebar_summary)) =
        lookup_toolbar_context(node.id.as_ref(), weak, cx)
    else {
        return div().into_any_element();
    };
    let subagent_count = session.total_subagents();
    let mut bar = h_flex()
        .items_center()
        .gap_1()
        .px_1p5()
        .py_1()
        .rounded(tokens.surface_radius)
        .bg(tokens.surface)
        .border_1()
        .border_color(tokens.line);
    if !sidebar_summary {
        bar = bar.child(transcript_action_button(&session.id, true, false, weak));
    }
    bar = bar.child(transcript_action_button(
        &session.id,
        false,
        sidebar_summary,
        weak,
    ));
    if subagent_count > 0 && !already_root {
        bar = bar.child(subagents_toolbar_button(&session.id, subagent_count, weak));
    }
    bar.into_any_element()
}

fn lookup_toolbar_context(
    id: &str,
    weak: &WeakEntity<SessionFlow>,
    cx: &App,
) -> Option<(Arc<SessionRecord>, bool, bool)> {
    let board = weak.upgrade()?;
    let this = board.read(cx);
    let session = this.active_fleet().find_session_arc(id)?;
    let already_root = this.is_subagents_root(id);
    let sidebar_summary = this.view.docks.sidebar_summary;
    Some((session, already_root, sidebar_summary))
}

fn transcript_action_button(
    session_id: &str,
    summary_only: bool,
    primary_full: bool,
    weak: &WeakEntity<SessionFlow>,
) -> AnyElement {
    let target = session_id.to_owned();
    let weak = weak.clone();
    let (prefix, intent, icon, label, tip) = if summary_only {
        (
            "summary",
            Intent::Primary,
            IconName::FileText,
            "Summary",
            "Quick summary view (s · double-click · Esc to go back)",
        )
    } else if primary_full {
        (
            "transcript",
            Intent::Primary,
            IconName::Eye,
            "Full transcript",
            "Open full transcript with diffs, tools, and thinking (Enter · double-click)",
        )
    } else {
        (
            "transcript",
            Intent::Neutral,
            IconName::Eye,
            "Full",
            "Open detailed transcript (Enter · Esc to go back)",
        )
    };
    action_button(
        SharedString::from(format!("sf-node-{prefix}-{session_id}")),
        intent,
        Some(icon),
        label,
    )
    .tooltip(tip)
    .on_click(move |_: &ClickEvent, window, cx| {
        let _ = weak.update(cx, |this, cx| {
            if summary_only {
                this.open_summary(&target, Some(window), cx);
            } else {
                this.open_transcript(&target, Some(window), cx);
            }
        });
    })
    .into_any_element()
}

fn subagents_toolbar_button(
    session_id: &str,
    subagent_count: usize,
    weak: &WeakEntity<SessionFlow>,
) -> AnyElement {
    let target = session_id.to_owned();
    let weak = weak.clone();
    action_button(
        SharedString::from(format!("sf-node-subagents-{session_id}")),
        Intent::Neutral,
        Some(IconName::GitBranch),
        format!("Sub-agents ({subagent_count})"),
    )
    .on_click(move |_: &ClickEvent, window, cx| {
        let _ = weak.update(cx, |this, cx| {
            this.open_subagents(&target, Some(window), cx);
        });
    })
    .into_any_element()
}
