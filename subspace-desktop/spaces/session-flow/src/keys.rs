//! Board-local keyboard bindings and action dispatch for Session Flow.

use gpui_kit::{App, Context, Div, InteractiveElement as _, KeyBinding, actions};
use subspace_framework::dashboard::{Activate, CloseDetail, Dashboard as _, KeyHelp, view_keys};

use crate::SessionFlow;
use crate::model::{TranscriptDetail, WalkDirection};

actions!(
    session_flow_board,
    [
        QuickSummary,
        DetailSummary,
        DetailCompact,
        DetailDetailed,
        DetailEverything,
        PreviousHop,
        NextHop,
    ]
);

pub(crate) const HELP: &[KeyHelp] = &[
    KeyHelp::new("Double-click / s", "Quick summary of selected node"),
    KeyHelp::new("Enter", "Open transcript of selected node"),
    KeyHelp::new("Esc", "Return to previous view"),
    KeyHelp::new(
        "1–4",
        "Transcript detail: Summary / Compact / Detailed / Everything",
    ),
    KeyHelp::new("[ / ]", "Previous / next conversation hop"),
    KeyHelp::new("Scroll / Drag", "Pan the session graph"),
    KeyHelp::new("Cmd+Scroll / Pinch", "Zoom toward cursor"),
    KeyHelp::new("Hold T", "Trace connected conversation links"),
];

pub(crate) fn bind(cx: &mut App) {
    let context = view_keys(SessionFlow::ID);
    let context = Some(context.as_str());
    cx.bind_keys([
        KeyBinding::new("s", QuickSummary, context),
        KeyBinding::new("1", DetailSummary, context),
        KeyBinding::new("2", DetailCompact, context),
        KeyBinding::new("3", DetailDetailed, context),
        KeyBinding::new("4", DetailEverything, context),
        KeyBinding::new("[", PreviousHop, context),
        KeyBinding::new("]", NextHop, context),
    ]);
}

pub(crate) fn attach_handlers(root: Div, cx: &mut Context<SessionFlow>) -> Div {
    root.on_action(cx.listener(|this, _: &CloseDetail, window, cx| {
        this.go_back(Some(window), cx);
    }))
    .on_action(cx.listener(|this, _: &Activate, window, cx| {
        this.open_selected_transcript(None, Some(window), cx);
    }))
    .on_action(cx.listener(|this, _: &QuickSummary, window, cx| {
        this.trigger_quick_summary(Some(window), cx);
    }))
    .on_action(cx.listener(|this, _: &DetailSummary, _, cx| {
        this.set_transcript_detail(TranscriptDetail::Summary, cx);
    }))
    .on_action(cx.listener(|this, _: &DetailCompact, _, cx| {
        this.set_transcript_detail(TranscriptDetail::Compact, cx);
    }))
    .on_action(cx.listener(|this, _: &DetailDetailed, _, cx| {
        this.set_transcript_detail(TranscriptDetail::Detailed, cx);
    }))
    .on_action(cx.listener(|this, _: &DetailEverything, _, cx| {
        this.set_transcript_detail(TranscriptDetail::Everything, cx);
    }))
    .on_action(cx.listener(|this, _: &PreviousHop, _, cx| {
        this.walk_hop(WalkDirection::Previous, cx);
    }))
    .on_action(cx.listener(|this, _: &NextHop, _, cx| {
        this.walk_hop(WalkDirection::Next, cx);
    }))
}
