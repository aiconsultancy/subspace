//! Read-only full session transcript viewer capped at `workspace::READING_WIDTH_PX`.
//! Supports both full long-running session history and thread-sliced turns with
//! source transport badges (`IRC`, `Slack`, `Teams`).

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    StatefulInteractiveElement as _, Styled as _, div, px,
};
use subspace_framework::dashboard::{Tokens, feedback, heading_font, workspace};

use crate::model::{SessionStatus, TranscriptDetail, TranscriptScope};
use crate::records::{
    ConversationThread, SessionRecord, TranscriptTurn, transcript_stats, turn_thread_ref,
};
use crate::theme;
use crate::transcript_diff::render_turn_rollup;
use crate::transcript_items::{ItemCtx, render_item};

const STATUS_DOT_PX: f32 = 7.0;
const LIVE_DOT_PX: f32 = 8.0;
const PULSE_FRAMES: usize = 3;

pub(crate) struct TranscriptView<'a> {
    pub session: Option<&'a SessionRecord>,
    pub scoped_thread_id: Option<&'a str>,
    pub active_thread: Option<&'a ConversationThread>,
    pub detail: TranscriptDetail,
    pub scope: TranscriptScope,
    pub stream_ticks: usize,
}

/// Render the full scrollable read-only transcript page.
pub(crate) fn render(view: &TranscriptView<'_>, cx: &App) -> AnyElement {
    let tokens = Tokens::current(cx);
    let Some(session) = view.session else {
        return v_flex()
            .id("sf-transcript-missing")
            .size_full()
            .p_6()
            .child(feedback::empty_line(
                &tokens,
                "sf-transcript-missing-text",
                "Select a node from the graph to inspect its session transcript.",
            ))
            .into_any_element();
    };
    let filtered_turns = select_turns(session, view.scoped_thread_id, view.scope);
    let thread_notice =
        thread_scope_blocks(view, filtered_turns.len(), session.turns.len(), &tokens);
    let mut column = v_flex()
        .w_full()
        .max_w(px(workspace::READING_WIDTH_PX))
        .min_w_0()
        .px(workspace::text_edge(&tokens))
        .py_5()
        .gap_5()
        .child(header_summary(session, &tokens, cx))
        .children(thread_notice);
    for (number, turn) in filtered_turns {
        column = column.child(render_turn(number, turn, view.detail, &tokens, cx));
    }
    if session.status == SessionStatus::Streaming {
        column = column.child(streaming_banner(view.stream_ticks, &tokens));
    }
    v_flex()
        .id("sf-transcript-scroll")
        .size_full()
        .min_h_0()
        .overflow_y_scroll()
        .bg(tokens.bg)
        .child(h_flex().w_full().justify_center().child(column))
        .into_any_element()
}

fn thread_scope_blocks(
    view: &TranscriptView<'_>,
    shown: usize,
    total: usize,
    tokens: &Tokens,
) -> Vec<AnyElement> {
    let Some(thread_id) = view.scoped_thread_id else {
        return Vec::new();
    };
    if view.scope != TranscriptScope::ThreadOnly {
        return Vec::new();
    }
    let badge = view
        .active_thread
        .map(|thread| thread.thread_ref.display_badge())
        .unwrap_or_else(|| format!("Unavailable thread ({thread_id})"));
    let mut blocks = vec![thread_slice_banner(&badge, shown, total, tokens)];
    if shown == 0 {
        let empty_msg = if view.active_thread.is_some() {
            "No turns in this session are attributed to this thread. Switch to Full session to inspect all turns and session-wide diffs."
        } else {
            "Selected thread is no longer in the current graph. Switch to Full session to inspect all turns and session-wide diffs."
        };
        blocks.push(
            feedback::empty_line(tokens, "sf-transcript-thread-empty", empty_msg)
                .into_any_element(),
        );
    }
    blocks
}

pub(crate) fn select_turns<'a>(
    session: &'a SessionRecord,
    scoped_thread_id: Option<&str>,
    scope: TranscriptScope,
) -> Vec<(usize, &'a TranscriptTurn)> {
    let thread_id = match (scoped_thread_id, scope) {
        (Some(id), TranscriptScope::ThreadOnly) => Some(id),
        _ => None,
    };
    session
        .turns
        .iter()
        .enumerate()
        .map(|(index, turn)| (index + 1, turn))
        .filter(|(_, turn)| thread_id.is_none_or(|id| turn.thread_id.as_deref() == Some(id)))
        .collect()
}

fn thread_slice_banner(badge: &str, shown: usize, total: usize, tokens: &Tokens) -> AnyElement {
    let label =
        format!("Thread view · {badge} ({shown} of {total} turns in this long-running session)");
    h_flex()
        .w_full()
        .items_center()
        .justify_between()
        .px_3()
        .py_2()
        .rounded(tokens.control_radius)
        .bg(tokens.surface)
        .border_1()
        .border_color(tokens.line)
        .child(
            div()
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::MEDIUM)
                .text_color(tokens.accent)
                .child(label),
        )
        .into_any_element()
}

fn header_summary(session: &SessionRecord, tokens: &Tokens, cx: &App) -> AnyElement {
    let meta = format!(
        "{} · {} · {} · {} · Read-only",
        session.session_id,
        session.model,
        session.source,
        transcript_stats(session),
    );
    v_flex()
        .w_full()
        .gap_1p5()
        .pb_3()
        .border_b_1()
        .border_color(tokens.line)
        .child(title_row(session, tokens, cx))
        .child(
            div()
                .text_size(tokens.secondary_size())
                .text_color(tokens.muted)
                .child(meta),
        )
        .into_any_element()
}

fn title_row(session: &SessionRecord, tokens: &Tokens, cx: &App) -> AnyElement {
    let role_color = theme::role_accent(session.role, tokens);
    h_flex()
        .w_full()
        .justify_between()
        .items_center()
        .gap_3()
        .child(
            h_flex()
                .items_baseline()
                .gap_2()
                .child(
                    div()
                        .font_family(heading_font(cx))
                        .text_size(tokens.heading_font)
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(tokens.fg_strong)
                        .child(session.agent_name.clone()),
                )
                .child(
                    div()
                        .text_size(tokens.secondary_size())
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(role_color)
                        .child(session.role.label()),
                ),
        )
        .child(status_badge(session.status, tokens))
        .into_any_element()
}

fn status_badge(status: SessionStatus, tokens: &Tokens) -> AnyElement {
    let status_tone = theme::status_color(status, tokens);
    let label = match status {
        SessionStatus::Streaming => "Streaming live",
        other => other.label(),
    };
    h_flex()
        .items_center()
        .gap_1p5()
        .child(div().size(px(STATUS_DOT_PX)).rounded_full().bg(status_tone))
        .child(
            div()
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::MEDIUM)
                .text_color(status_tone)
                .child(label),
        )
        .into_any_element()
}

fn render_turn(
    number: usize,
    turn: &TranscriptTurn,
    detail: TranscriptDetail,
    tokens: &Tokens,
    cx: &App,
) -> AnyElement {
    let status_tone = theme::status_color(turn.status, tokens);
    let thread_suffix = turn_thread_ref(turn)
        .map(|reference| format!(" · {}", reference.display_badge()))
        .unwrap_or_default();
    let header = h_flex()
        .w_full()
        .justify_between()
        .items_center()
        .child(
            div()
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.muted)
                .child(format!(
                    "TURN {number} · {} · {} in / {} out{thread_suffix}",
                    turn.started_label, turn.tokens_in, turn.tokens_out
                )),
        )
        .child(
            div()
                .text_size(tokens.secondary_size())
                .text_color(status_tone)
                .child(turn.status.label()),
        );

    let items: Vec<AnyElement> = turn
        .items
        .iter()
        .enumerate()
        .filter_map(|(index, item)| {
            let ctx = ItemCtx {
                prefix: "sf",
                turn_id: &turn.id,
                index,
                detail,
                tokens,
            };
            render_item(&ctx, item, cx)
        })
        .collect();

    let rollup = render_turn_rollup(turn, detail, tokens);
    v_flex()
        .w_full()
        .gap_2p5()
        .child(header)
        .children(rollup)
        .children(items)
        .into_any_element()
}

pub(crate) fn streaming_banner(ticks: usize, tokens: &Tokens) -> AnyElement {
    let pulse = match ticks % PULSE_FRAMES {
        0 => ".",
        1 => "..",
        _ => "...",
    };
    h_flex()
        .w_full()
        .items_center()
        .gap_2()
        .px_3()
        .py_2()
        .rounded(tokens.control_radius)
        .bg(tokens.pane)
        .border_1()
        .border_color(tokens.green)
        .child(div().size(px(LIVE_DOT_PX)).rounded_full().bg(tokens.green))
        .child(
            div()
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::MEDIUM)
                .text_color(tokens.green)
                .child(format!("Watching active session stream live{pulse}")),
        )
        .into_any_element()
}
