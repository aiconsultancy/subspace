//! Single-pass message body and reference parsing for transcript rows.

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{App, SharedString, Styled as _};

use super::super::text;
use super::{Entry, Rendered, RowContext, Tokens, marks, markup, style};

pub(super) enum BodyText<'a> {
    Rich(&'a Rendered),
    Plain(style::LineView),
}

pub(super) struct ParsedBody {
    pub rendered: Option<Rendered>,
    plain: Option<style::LineView>,
    pub refs: Vec<markup::Ref>,
    pub issues: Vec<String>,
}

impl ParsedBody {
    pub(super) fn body_text(&mut self, entry: &Entry, mentions: &markup::Mentions) -> BodyText<'_> {
        if let Some(rendered) = &self.rendered {
            BodyText::Rich(rendered)
        } else {
            BodyText::Plain(
                self.plain
                    .take()
                    .unwrap_or_else(|| style::message_view(entry, mentions)),
            )
        }
    }
}

pub(super) fn body(
    entry: &Entry,
    content: BodyText<'_>,
    context: &RowContext,
    tokens: &Tokens,
    cx: &App,
) -> subspace_framework::dashboard::rich::RichText {
    let id = SharedString::from(format!("irc-line:{}:text", entry.seq));
    let thread_only = context.threads && entry.line.reply_to.is_some();
    let (shown, base, italic, styled) = match content {
        BodyText::Rich(rendered) => {
            let (base, italic) = style::message_tone(entry);
            (rendered.clone(), base, italic, None)
        }
        BodyText::Plain(view) => {
            let styled = marks::marked(entry, view.styled, None, context, cx);
            (
                text::literal(&styled, tokens),
                view.base,
                view.italic,
                Some(styled),
            )
        }
    };
    text::prepared(
        id,
        shown,
        base,
        Some(marks::handlers(context, styled, thread_only)),
        cx,
    )
    .when_some(context.virtual_row, text::virtual_row)
    .w_full()
    .min_w_0()
    .text_size(tokens.row_font)
    .text_color(tokens.tone(base))
    .when(italic, |body| body.italic())
}

pub(super) fn parse_body(
    original: &Entry,
    entry: &Entry,
    rewritten: bool,
    mentions: &markup::Mentions,
) -> ParsedBody {
    let rendered = markup::rich(&entry.line.text, mentions);
    let plain = rendered
        .is_none()
        .then(|| style::message_view(entry, mentions));
    let refs = extracted_refs(
        original,
        rewritten,
        rendered.as_ref(),
        plain.as_ref(),
        mentions,
    );
    let issues = markup::issues_from(&refs);
    ParsedBody {
        rendered,
        plain,
        refs,
        issues,
    }
}

/// Extracts every reference from `original` once, reusing the already-parsed
/// Markdown or plain styled view whenever `entry` was not rewritten.
fn extracted_refs(
    original: &Entry,
    rewritten: bool,
    rendered: Option<&Rendered>,
    plain: Option<&style::LineView>,
    mentions: &markup::Mentions,
) -> Vec<markup::Ref> {
    if let Some(rendered) = rendered {
        return rendered
            .refs
            .iter()
            .map(|(_, found)| found.clone())
            .collect();
    }
    if !rewritten && let Some(view) = plain {
        return view
            .styled
            .refs
            .iter()
            .map(|(_, found)| found.clone())
            .collect();
    }
    markup::references(&original.line.text, mentions, None)
}
