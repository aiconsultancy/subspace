//! Interactive sample for the shared file-drop target.

use gpui_kit::component::v_flex;
use gpui_kit::{App, Context, Entity, ParentElement as _, Styled as _, Subscription, Window, div};
use subspace_dashboard::{ChatInput, Tokens};

use super::{INPUT_BOX, compact_reply};
use crate::{
    ComponentGallery,
    samples::{Sample, bounded, sample},
};

pub(super) struct Demo {
    input: Entity<ChatInput>,
    received: usize,
    _submit: Subscription,
}

impl Demo {
    pub(super) fn new(window: &mut Window, cx: &mut App) -> Self {
        let (input, submit) = compact_reply(window, cx);
        Self {
            input,
            received: 0,
            _submit: submit,
        }
    }
}

pub(in crate::samples) fn sample_targets(
    gallery: &ComponentGallery,
    tokens: &Tokens,
    _: &mut Window,
    cx: &mut Context<ComponentGallery>,
) -> Vec<Sample> {
    let demo = &gallery.retained.messaging.file_drop;
    let target = subspace_dashboard::chat_input::file_drop::target(
        demo.input.clone(),
        true,
        cx.listener(|gallery, paths: &gpui_kit::ExternalPaths, _, cx| {
            gallery.retained.messaging.file_drop.received = paths.0.len();
            cx.notify();
        }),
        cx,
    );
    let contents = v_flex()
        .gap_2()
        .child(target)
        .children((demo.received > 0).then(|| {
            div()
                .text_color(tokens.muted)
                .child(format!("Files received by this sample: {}", demo.received))
        }));
    vec![sample(
        "Drop files onto the highlighted composer",
        bounded(INPUT_BOX, tokens, contents),
    )]
}
