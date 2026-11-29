//! The scrollable message preview shared by Comms and thread links.

use gpui_kit::component::{tooltip::Tooltip, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyView, App, FontWeight, InteractiveElement as _, IntoElement, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, Window, div,
    rems,
};
use subspace_framework::dashboard::{Tokens, Tone};

use crate::markup::{self, Mentions, Rendered};
use crate::state::Entry;

const WIDTH_REM: f32 = 30.;
const HEIGHT_REM: f32 = 18.;
const VIEWPORT_SHARE: f32 = 0.5;

pub(crate) struct Message {
    seq: i64,
    author: String,
    text: Rendered,
    tone: Tone,
    italic: bool,
}

impl Message {
    pub(crate) fn new(entry: &Entry, mentions: &Mentions, cx: &App) -> Self {
        let view = crate::style::message_view(entry, mentions);
        let text = markup::rich(&entry.line.text, mentions)
            .unwrap_or_else(|| crate::text::literal(&view.styled, &Tokens::current(cx)));
        Self {
            seq: entry.seq,
            author: entry.line.from.clone().unwrap_or_default(),
            text,
            tone: view.base,
            italic: view.italic,
        }
    }

    fn render(&self, tokens: &Tokens, cx: &App) -> impl IntoElement {
        let id = SharedString::from(format!("irc-preview-message:{}", self.seq));
        v_flex()
            .gap_1()
            .children((!self.author.is_empty()).then(|| {
                div()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(tokens.muted)
                    .child(self.author.clone())
            }))
            .child(
                crate::text::prepared(id, self.text.clone(), self.tone, None, cx)
                    .w_full()
                    .min_w_0()
                    .text_size(tokens.row_font)
                    .when(self.italic, |body| body.italic()),
            )
    }
}

pub(crate) fn tooltip(
    messages: Vec<Message>,
    heading: Option<String>,
    window: &mut Window,
    cx: &mut App,
) -> AnyView {
    Tooltip::element(move |window, cx| {
        let tokens = Tokens::current(cx);
        let size = window.bounds().size;
        let width = rems(WIDTH_REM)
            .to_pixels(window.rem_size())
            .min(size.width * VIEWPORT_SHARE);
        let height = rems(HEIGHT_REM)
            .to_pixels(window.rem_size())
            .min(size.height * VIEWPORT_SHARE);
        v_flex()
            .w(width)
            .gap_2()
            .py_2()
            .children(heading.as_ref().map(|value| {
                div()
                    .text_color(tokens.muted)
                    .text_size(tokens.caption_size())
                    .child(value.clone())
            }))
            .child(
                div()
                    .id("irc-comms-rich-preview")
                    .test_support()
                    .max_h(height)
                    .overflow_y_scroll()
                    .child(
                        v_flex()
                            .gap_3()
                            .children(messages.iter().map(|message| message.render(&tokens, cx))),
                    ),
            )
    })
    .build(window, cx)
}
