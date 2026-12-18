//! Tiered tool-call renderers (`Compact` one-line summaries vs `Detailed` and
//! `Everything` cards with full structured inputs and outputs).

use gpui_kit::component::{ActiveTheme as _, h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, Styled as _, div,
};
use subspace_framework::dashboard::Tokens;

use crate::model::{SessionStatus, TranscriptDetail};
use crate::theme;

pub(crate) struct ToolCard<'a> {
    pub id: SharedString,
    pub name: &'a str,
    pub summary: &'a str,
    pub status: SessionStatus,
    pub input: &'a str,
    pub output: &'a str,
}

pub(crate) fn render_tool_call(
    tool: &ToolCard<'_>,
    detail: TranscriptDetail,
    tokens: &Tokens,
    cx: &App,
) -> Option<AnyElement> {
    match detail {
        TranscriptDetail::Summary => None,
        TranscriptDetail::Compact => Some(compact_tool_row(tool, tokens, cx)),
        TranscriptDetail::Detailed | TranscriptDetail::Everything => {
            Some(detailed_tool_card(tool, tokens, cx))
        }
    }
}

fn compact_tool_row(tool: &ToolCard<'_>, tokens: &Tokens, cx: &App) -> AnyElement {
    let tone = theme::status_color(tool.status, tokens);
    let mono = cx.theme().mono_font_family.clone();
    let mut left = h_flex().flex_1().min_w_0().items_center().gap_2().child(
        div()
            .flex_shrink_0()
            .font_family(mono)
            .text_size(tokens.secondary_size())
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(tokens.cyan)
            .child(tool.name.to_owned()),
    );
    if !tool.summary.is_empty() {
        left = left.child(
            div()
                .flex_1()
                .min_w_0()
                .text_size(tokens.secondary_size())
                .text_color(tokens.fg)
                .truncate()
                .child(format!("— {}", tool.summary)),
        );
    }

    h_flex()
        .id(tool.id.clone())
        .w_full()
        .min_w_0()
        .items_center()
        .justify_between()
        .gap_3()
        .px_2p5()
        .py_1p5()
        .rounded(tokens.control_radius)
        .bg(tokens.pane)
        .border_1()
        .border_color(tokens.line)
        .child(left)
        .child(
            div()
                .flex_shrink_0()
                .text_size(tokens.secondary_size())
                .text_color(tone)
                .child(tool.status.label()),
        )
        .into_any_element()
}

fn detailed_tool_card(tool: &ToolCard<'_>, tokens: &Tokens, cx: &App) -> AnyElement {
    let mono = cx.theme().mono_font_family.clone();
    v_flex()
        .id(tool.id.clone())
        .w_full()
        .min_w_0()
        .gap_1p5()
        .p_2p5()
        .rounded(tokens.control_radius)
        .bg(tokens.pane)
        .border_1()
        .border_color(tokens.line)
        .child(tool_card_header(tool, mono.clone(), tokens))
        .children(tool_io_sections(tool, mono, tokens))
        .into_any_element()
}

fn tool_card_header(tool: &ToolCard<'_>, mono: SharedString, tokens: &Tokens) -> AnyElement {
    let tone = theme::status_color(tool.status, tokens);
    let summary = (!tool.summary.is_empty()).then(|| {
        div()
            .flex_1()
            .min_w_0()
            .text_size(tokens.secondary_size())
            .text_color(tokens.muted)
            .truncate()
            .child(format!("— {}", tool.summary))
    });
    h_flex()
        .w_full()
        .justify_between()
        .items_center()
        .gap_2()
        .child(
            h_flex()
                .flex_1()
                .min_w_0()
                .items_center()
                .gap_2()
                .child(
                    div()
                        .flex_shrink_0()
                        .font_family(mono)
                        .text_size(tokens.secondary_size())
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(tokens.cyan)
                        .child(format!("tool: {}", tool.name)),
                )
                .children(summary),
        )
        .child(
            div()
                .flex_shrink_0()
                .text_size(tokens.secondary_size())
                .text_color(tone)
                .child(tool.status.label()),
        )
        .into_any_element()
}

fn tool_io_sections(tool: &ToolCard<'_>, mono: SharedString, tokens: &Tokens) -> Vec<AnyElement> {
    [("INPUT", tool.input), ("OUTPUT", tool.output)]
        .into_iter()
        .filter(|(_, body)| !body.is_empty())
        .map(|(label, body)| {
            v_flex()
                .w_full()
                .min_w_0()
                .gap_0p5()
                .px_2()
                .py_1p5()
                .rounded(tokens.control_radius)
                .bg(tokens.bg)
                .overflow_hidden()
                .child(
                    div()
                        .text_size(tokens.secondary_size())
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(tokens.muted)
                        .child(label),
                )
                .child(
                    div()
                        .w_full()
                        .min_w_0()
                        .font_family(mono.clone())
                        .text_size(tokens.mono_font)
                        .text_color(tokens.fg)
                        .child(body.to_owned()),
                )
                .into_any_element()
        })
        .collect()
}
