//! File edit summary pills (`Compact`), colour-coded unified diff cards
//! (`Detailed` and `Everything`), and Summary-mode turn rollups.

use gpui_kit::component::{ActiveTheme as _, h_flex, v_flex};
use gpui_kit::{
    AnyElement, App, FontWeight, Hsla, InteractiveElement as _, IntoElement as _,
    ParentElement as _, SharedString, Styled as _, div, px,
};
use subspace_framework::dashboard::Tokens;

use crate::diff_runs::{DiffLineKind, DiffRun, MAX_DIFF_LINES, partition_diff_runs};
use crate::model::TranscriptDetail;
use crate::records::{TranscriptItem, TranscriptTurn};

const DIFF_ADD_BG_ALPHA: f32 = 0.12;
const DIFF_DEL_BG_ALPHA: f32 = 0.12;
const DIFF_HUNK_BG_ALPHA: f32 = 0.08;
const DIFF_LINE_HEIGHT_PX: f32 = 17.0;

pub(crate) struct FileEditCard<'a> {
    pub id: SharedString,
    pub path: &'a str,
    pub summary: &'a str,
    pub additions: usize,
    pub deletions: usize,
    pub diff: &'a str,
}

/// Render a compact activity rollup banner in `Summary` mode for hidden turn items.
pub(crate) fn render_turn_rollup(
    turn: &TranscriptTurn,
    detail: TranscriptDetail,
    tokens: &Tokens,
) -> Option<AnyElement> {
    if detail.shows_tool_rows() {
        return None;
    }
    let summary = hidden_items_summary(&turn.items)?;
    Some(
        div()
            .w_full()
            .px_2p5()
            .py_1()
            .rounded(tokens.control_radius)
            .bg(tokens.surface)
            .text_size(tokens.secondary_size())
            .text_color(tokens.muted)
            .child(format!(
                "Hidden in Summary · {summary} (press 2–4 for detail)"
            ))
            .into_any_element(),
    )
}

/// Summarise hidden tools, file edits, and thinking blocks in one compact string.
pub(crate) fn hidden_items_summary(items: &[TranscriptItem]) -> Option<String> {
    let (tools, edits, adds, dels, thinking) = items.iter().fold(
        (0usize, 0usize, 0usize, 0usize, 0usize),
        |(t, e, a, d, r), item| match item {
            TranscriptItem::ToolCall { .. } => (t + 1, e, a, d, r),
            TranscriptItem::FileEdit {
                additions,
                deletions,
                ..
            } => (t, e + 1, a + additions, d + deletions, r),
            TranscriptItem::Reasoning { .. } => (t, e, a, d, r + 1),
            TranscriptItem::Prompt { .. } | TranscriptItem::Reply { .. } => (t, e, a, d, r),
        },
    );
    let parts: Vec<String> = [
        (tools > 0).then(|| format!("{tools} tool(s)")),
        (edits > 0).then(|| format!("{edits} edit(s) (+{adds} -{dels})")),
        (thinking > 0).then(|| format!("{thinking} thinking")),
    ]
    .into_iter()
    .flatten()
    .collect();
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// Render a file edit according to the active transcript detail level.
pub(crate) fn render_file_edit(
    edit: &FileEditCard<'_>,
    detail: TranscriptDetail,
    tokens: &Tokens,
    cx: &App,
) -> Option<AnyElement> {
    match detail {
        TranscriptDetail::Summary => None,
        TranscriptDetail::Compact => Some(compact_edit_row(edit, tokens, cx)),
        TranscriptDetail::Detailed | TranscriptDetail::Everything => {
            Some(detailed_edit_card(edit, tokens, cx))
        }
    }
}

fn edit_stats_badge(additions: usize, deletions: usize, tokens: &Tokens) -> AnyElement {
    h_flex()
        .flex_shrink_0()
        .items_center()
        .gap_1p5()
        .child(
            div()
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.green)
                .child(format!("+{additions}")),
        )
        .child(
            div()
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.red)
                .child(format!("-{deletions}")),
        )
        .into_any_element()
}

fn edit_path_title(path: &str, summary: &str, mono: SharedString, tokens: &Tokens) -> AnyElement {
    let mut row = h_flex()
        .flex_1()
        .min_w_0()
        .items_center()
        .gap_2()
        .child(
            div()
                .flex_shrink_0()
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.yellow)
                .child("EDIT"),
        )
        .child(
            div()
                .font_family(mono)
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong)
                .truncate()
                .child(path.to_owned()),
        );
    if !summary.is_empty() {
        row = row.child(
            div()
                .flex_1()
                .min_w_0()
                .text_size(tokens.secondary_size())
                .text_color(tokens.muted)
                .truncate()
                .child(format!("— {summary}")),
        );
    }
    row.into_any_element()
}

fn compact_edit_row(edit: &FileEditCard<'_>, tokens: &Tokens, cx: &App) -> AnyElement {
    let mono = cx.theme().mono_font_family.clone();
    h_flex()
        .id(edit.id.clone())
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
        .child(edit_path_title(edit.path, edit.summary, mono, tokens))
        .child(edit_stats_badge(edit.additions, edit.deletions, tokens))
        .into_any_element()
}

fn detailed_edit_card(edit: &FileEditCard<'_>, tokens: &Tokens, cx: &App) -> AnyElement {
    let mono = cx.theme().mono_font_family.clone();
    v_flex()
        .id(edit.id.clone())
        .w_full()
        .min_w_0()
        .gap_1p5()
        .p_2p5()
        .rounded(tokens.control_radius)
        .bg(tokens.pane)
        .border_1()
        .border_color(tokens.line)
        .child(
            h_flex()
                .w_full()
                .min_w_0()
                .items_center()
                .justify_between()
                .gap_2()
                .child(edit_path_title(edit.path, "", mono.clone(), tokens))
                .child(edit_stats_badge(edit.additions, edit.deletions, tokens)),
        )
        .children(edit_summary_line(edit.summary, tokens))
        .children(diff_block(edit.diff, mono, tokens))
        .into_any_element()
}

fn edit_summary_line(summary: &str, tokens: &Tokens) -> Option<AnyElement> {
    if summary.is_empty() {
        return None;
    }
    Some(
        div()
            .text_size(tokens.secondary_size())
            .text_color(tokens.muted)
            .child(summary.to_owned())
            .into_any_element(),
    )
}

fn diff_block(diff: &str, mono: SharedString, tokens: &Tokens) -> Option<AnyElement> {
    if diff.is_empty() {
        return None;
    }
    let preview = partition_diff_runs(diff, MAX_DIFF_LINES);
    let rows = preview
        .runs
        .into_iter()
        .map(|run| render_diff_run(run, mono.clone(), tokens));
    let truncation = render_diff_truncation_note(preview.omitted_lines, tokens);

    Some(
        v_flex()
            .w_full()
            .min_w_0()
            .py_1()
            .rounded(tokens.control_radius)
            .bg(tokens.bg)
            .border_1()
            .border_color(tokens.hair)
            .overflow_hidden()
            .children(rows)
            .children(truncation)
            .into_any_element(),
    )
}

fn render_diff_run(run: DiffRun, mono: SharedString, tokens: &Tokens) -> AnyElement {
    let (bg, fg): (Option<Hsla>, Hsla) = match run.kind {
        DiffLineKind::Hunk => (Some(tokens.cyan.opacity(DIFF_HUNK_BG_ALPHA)), tokens.cyan),
        DiffLineKind::Addition => (Some(tokens.green.opacity(DIFF_ADD_BG_ALPHA)), tokens.green),
        DiffLineKind::Deletion => (Some(tokens.red.opacity(DIFF_DEL_BG_ALPHA)), tokens.red),
        DiffLineKind::Context => (None, tokens.fg),
    };
    let mut row = div()
        .w_full()
        .min_w_0()
        .px_2()
        .font_family(mono)
        .text_size(tokens.mono_font)
        .line_height(px(DIFF_LINE_HEIGHT_PX))
        .text_color(fg)
        .child(run.text);
    if let Some(fill) = bg {
        row = row.bg(fill);
    }
    row.into_any_element()
}

fn render_diff_truncation_note(omitted_lines: usize, tokens: &Tokens) -> Option<AnyElement> {
    if omitted_lines == 0 {
        return None;
    }
    let word = if omitted_lines == 1 { "line" } else { "lines" };
    Some(
        div()
            .w_full()
            .min_w_0()
            .px_2()
            .pt_1()
            .text_size(tokens.secondary_size())
            .text_color(tokens.muted)
            .child(format!("… {omitted_lines} more diff {word} omitted"))
            .into_any_element(),
    )
}
