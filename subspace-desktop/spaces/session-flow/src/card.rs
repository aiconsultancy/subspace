//! Custom `gpui-flow` session card renderer (full cards for Rear Admiral,
//! Captains, and Crew; slim single-line mini nodes for sub-agents and nested
//! sub-sessions).

use std::sync::Arc;

use gpui_flow::FlowNode;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, Div, FontWeight, Hsla, InteractiveElement as _, IntoElement as _, MouseButton,
    MouseDownEvent, ParentElement as _, Styled as _, WeakEntity, div, px,
};
use subspace_framework::dashboard::Tokens;

use crate::SessionFlow;
use crate::model::{AgentRole, SessionStatus};
use crate::records::SessionRecord;
use crate::theme;

const EYEBROW_FONT_PX: f32 = 9.5;
const EYEBROW_LINE_PX: f32 = 12.0;
const TITLE_FONT_PX: f32 = 12.5;
const TITLE_LINE_PX: f32 = 16.0;
const MINI_FONT_PX: f32 = 11.0;
const MINI_LINE_PX: f32 = 14.0;
const SUMMARY_FONT_PX: f32 = 10.5;
const SUMMARY_LINE_PX: f32 = 13.5;
const FALLBACK_FONT_PX: f32 = 12.0;
const CARD_GAP_PX: f32 = 3.0;
const STATUS_DOT_PX: f32 = 6.0;
const STATUS_GAP_PX: f32 = 4.0;
const DOUBLE_CLICK_COUNT: usize = 2;

pub(crate) fn render_session_card(
    node: &FlowNode,
    weak: &WeakEntity<SessionFlow>,
    cx: &App,
) -> AnyElement {
    let tokens = theme::flow_tokens(cx);
    let Some(session) = lookup_session(node.id.as_ref(), weak, cx) else {
        return fallback_card(node, &tokens);
    };
    let accent = theme::role_accent(session.role, &tokens);
    let body = if session.role.is_mini() {
        mini_node_body(&session, accent, &tokens)
    } else {
        card_body(&session, accent, &tokens)
    };
    let target = session.id.clone();
    let dbl_weak = weak.clone();
    node.card_style
        .render(tokens.pane, tokens.line, accent, body)
        .on_mouse_down(
            MouseButton::Left,
            move |event: &MouseDownEvent, window, cx| {
                if event.click_count >= DOUBLE_CLICK_COUNT {
                    cx.stop_propagation();
                    let _ = dbl_weak.update(cx, |this, cx| {
                        this.open_node_on_double_click(&target, Some(window), cx);
                    });
                }
            },
        )
        .into_any_element()
}

fn lookup_session(
    id: &str,
    weak: &WeakEntity<SessionFlow>,
    cx: &App,
) -> Option<Arc<SessionRecord>> {
    weak.upgrade()
        .and_then(|board| board.read(cx).active_fleet().find_session_arc(id))
}

/// Slim single-line mini node body for sub-agents (inset rail) and nested
/// sub-sessions (flush accent + subtle `↳` prefix).
fn mini_node_body(session: &SessionRecord, accent: Hsla, tokens: &Tokens) -> Div {
    let status_tone = theme::status_color(session.status, tokens);
    let dot = div()
        .size(px(STATUS_DOT_PX))
        .flex_shrink_0()
        .rounded_full()
        .bg(status_tone);
    let compact_status = match session.status {
        SessionStatus::Streaming => "Live",
        SessionStatus::Active => "Active",
        SessionStatus::Queued => "Queued",
        SessionStatus::Completed => "Done",
        SessionStatus::Idle => "Idle",
        SessionStatus::Failed => "Failed",
    };

    let mut left = h_flex()
        .flex_1()
        .min_w_0()
        .items_center()
        .gap(px(STATUS_GAP_PX));
    if session.role == AgentRole::Subsession {
        left = left.child(
            div()
                .flex_shrink_0()
                .text_size(px(EYEBROW_FONT_PX))
                .line_height(px(EYEBROW_LINE_PX))
                .text_color(accent)
                .child("↳"),
        );
    }
    left = left.child(dot).child(
        div()
            .flex_1()
            .min_w_0()
            .text_size(px(MINI_FONT_PX))
            .line_height(px(MINI_LINE_PX))
            .font_weight(FontWeight::MEDIUM)
            .text_color(tokens.fg_strong)
            .truncate()
            .child(session.agent_name.clone()),
    );

    h_flex()
        .w_full()
        .min_w_0()
        .items_center()
        .justify_between()
        .gap_1p5()
        .child(left)
        .child(
            div()
                .flex_shrink_0()
                .text_size(px(EYEBROW_FONT_PX))
                .line_height(px(EYEBROW_LINE_PX))
                .font_weight(FontWeight::MEDIUM)
                .text_color(status_tone)
                .child(compact_status),
        )
}

fn card_body(session: &SessionRecord, accent: Hsla, tokens: &Tokens) -> Div {
    let status_tone = theme::status_color(session.status, tokens);
    let meta = build_card_meta(session, session.turns.len(), session.total_subagents());
    v_flex()
        .w_full()
        .min_w_0()
        .gap(px(CARD_GAP_PX))
        .child(card_eyebrow(session, accent, status_tone))
        .child(
            div()
                .text_size(px(TITLE_FONT_PX))
                .line_height(px(TITLE_LINE_PX))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong)
                .truncate()
                .child(session.agent_name.clone()),
        )
        .child(
            div()
                .text_size(px(SUMMARY_FONT_PX))
                .line_height(px(SUMMARY_LINE_PX))
                .text_color(tokens.fg)
                .truncate()
                .child(session.summary.clone()),
        )
        .child(
            div()
                .text_size(px(EYEBROW_FONT_PX))
                .line_height(px(EYEBROW_LINE_PX))
                .text_color(tokens.muted)
                .truncate()
                .child(meta),
        )
}

fn card_eyebrow(session: &SessionRecord, accent: Hsla, status_tone: Hsla) -> Div {
    h_flex()
        .w_full()
        .justify_between()
        .items_center()
        .gap_2()
        .child(
            div()
                .text_size(px(EYEBROW_FONT_PX))
                .line_height(px(EYEBROW_LINE_PX))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(accent)
                .child(session.role.label()),
        )
        .child(status_pill(session.status, status_tone))
}

fn status_pill(status: SessionStatus, tone: Hsla) -> Div {
    let dot = div().size(px(STATUS_DOT_PX)).rounded_full().bg(tone);
    h_flex()
        .items_center()
        .gap(px(STATUS_GAP_PX))
        .child(dot)
        .child(
            div()
                .text_size(px(EYEBROW_FONT_PX))
                .line_height(px(EYEBROW_LINE_PX))
                .font_weight(FontWeight::MEDIUM)
                .text_color(tone)
                .child(status.label()),
        )
}

fn build_card_meta(session: &SessionRecord, turns: usize, subagents: usize) -> String {
    let turn_word = if turns == 1 { "turn" } else { "turns" };
    if subagents > 0 {
        let sub_word = if subagents == 1 {
            "sub-agent"
        } else {
            "sub-agents"
        };
        format!(
            "{} · {turns} {turn_word} · {subagents} {sub_word}",
            session.model
        )
    } else {
        format!("{} · {turns} {turn_word}", session.model)
    }
}

fn fallback_card(node: &FlowNode, tokens: &Tokens) -> AnyElement {
    let body = div()
        .text_size(px(FALLBACK_FONT_PX))
        .font_weight(FontWeight::MEDIUM)
        .text_color(tokens.fg_strong)
        .truncate()
        .child(node.label.clone());
    node.card_style
        .render(tokens.pane, tokens.line, tokens.accent, body)
        .into_any_element()
}
