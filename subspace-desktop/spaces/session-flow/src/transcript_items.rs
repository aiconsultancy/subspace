//! Individual transcript item dispatch and prose renderers (prompt, thinking,
//! assistant reply), delegating tool calls and file diffs to sibling modules.

use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, App, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, Styled as _, div,
};
use subspace_framework::dashboard::Tokens;

use crate::model::TranscriptDetail;
use crate::records::TranscriptItem;
use crate::source_thread::{extract_thread_from_prompt, strip_source_header};
use crate::transcript_diff::{FileEditCard, render_file_edit};
use crate::transcript_tools::{ToolCard, render_tool_call};

pub(crate) struct ItemCtx<'a> {
    pub prefix: &'static str,
    pub turn_id: &'a str,
    pub index: usize,
    pub detail: TranscriptDetail,
    pub tokens: &'a Tokens,
}

pub(crate) fn render_item(
    ctx: &ItemCtx<'_>,
    item: &TranscriptItem,
    cx: &App,
) -> Option<AnyElement> {
    match item {
        TranscriptItem::Prompt { author, text } => Some(render_prompt(ctx, author, text)),
        TranscriptItem::Reasoning { text } => render_thinking(ctx, text),
        TranscriptItem::ToolCall {
            name,
            summary,
            status,
            input,
            output,
        } => render_tool_call(
            &ToolCard {
                id: item_id(ctx.prefix, "tool", ctx.turn_id, ctx.index),
                name,
                summary,
                status: *status,
                input,
                output,
            },
            ctx.detail,
            ctx.tokens,
            cx,
        ),
        TranscriptItem::FileEdit {
            path,
            summary,
            additions,
            deletions,
            diff,
        } => render_file_edit(
            &FileEditCard {
                id: item_id(ctx.prefix, "edit", ctx.turn_id, ctx.index),
                path,
                summary,
                additions: *additions,
                deletions: *deletions,
                diff,
            },
            ctx.detail,
            ctx.tokens,
            cx,
        ),
        TranscriptItem::Reply { text } => Some(render_reply(ctx, text)),
    }
}

fn item_id(prefix: &str, kind: &str, turn_id: &str, index: usize) -> SharedString {
    SharedString::from(format!("{prefix}-{kind}-{turn_id}-{index}"))
}

fn render_prompt(ctx: &ItemCtx<'_>, author: &str, text: &str) -> AnyElement {
    let tokens = ctx.tokens;
    let body = strip_source_header(text);
    let badge = extract_thread_from_prompt(text)
        .map(|reference| format!(" · {}", reference.display_badge()))
        .unwrap_or_default();
    v_flex()
        .id(item_id(ctx.prefix, "item", ctx.turn_id, ctx.index))
        .w_full()
        .min_w_0()
        .gap_1()
        .p_3()
        .rounded(tokens.surface_radius)
        .bg(tokens.pane)
        .border_1()
        .border_color(tokens.line)
        .child(
            div()
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.accent)
                .child(format!("PROMPT · {author}{badge}")),
        )
        .child(
            div()
                .text_size(tokens.row_font)
                .text_color(tokens.fg_strong)
                .child(body.to_owned()),
        )
        .into_any_element()
}

fn render_thinking(ctx: &ItemCtx<'_>, text: &str) -> Option<AnyElement> {
    if !ctx.detail.shows_thinking() {
        return None;
    }
    let tokens = ctx.tokens;
    Some(
        v_flex()
            .id(item_id(ctx.prefix, "item", ctx.turn_id, ctx.index))
            .w_full()
            .min_w_0()
            .gap_1()
            .px_3()
            .py_2()
            .rounded(tokens.control_radius)
            .bg(tokens.surface)
            .border_1()
            .border_color(tokens.line)
            .child(
                div()
                    .text_size(tokens.secondary_size())
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(tokens.magenta)
                    .child("THINKING"),
            )
            .child(
                div()
                    .text_size(tokens.secondary_size())
                    .text_color(tokens.muted)
                    .child(text.to_owned()),
            )
            .into_any_element(),
    )
}

fn render_reply(ctx: &ItemCtx<'_>, text: &str) -> AnyElement {
    let tokens = ctx.tokens;
    v_flex()
        .id(item_id(ctx.prefix, "item", ctx.turn_id, ctx.index))
        .w_full()
        .min_w_0()
        .gap_1()
        .px_1()
        .py_1()
        .child(
            div()
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong)
                .child("ASSISTANT"),
        )
        .child(
            div()
                .text_size(tokens.row_font)
                .text_color(tokens.fg)
                .child(text.to_owned()),
        )
        .into_any_element()
}
