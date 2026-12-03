//! Keep oversized text editable, with an explicit local-file export.

use std::path::Path;

use gpui_kit::component::{Disableable as _, h_flex};
use gpui_kit::{
    AppContext as _, Context, Entity, IntoElement, ParentElement as _, Render, Styled as _, Window,
    div,
};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::panel::IconName;
use subspace_framework::dashboard::{ChatInput, Tokens};

pub(super) struct Export {
    input: Entity<ChatInput>,
    saving: bool,
}

impl Export {
    pub(super) fn new(input: Entity<ChatInput>) -> Self {
        Self {
            input,
            saving: false,
        }
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        if self.saving {
            return;
        }
        let text = self.input.read(cx).text(cx);
        self.saving = true;
        cx.notify();
        let picker = cx.prompt_for_new_path(Path::new("."), Some("irc-draft.txt"));
        cx.spawn(async move |this, cx| {
            let result = match picker.await {
                Ok(Ok(Some(path))) => {
                    cx.background_spawn(async move {
                        subspace_framework::core::state::write_atomic(&path, &text)
                    })
                    .await
                }
                Ok(Ok(None)) | Err(_) => Ok(()),
                Ok(Err(error)) => Err(std::io::Error::other(error)),
            };
            let _ = this.update(cx, |this, cx| this.finished(result, cx));
        })
        .detach();
    }

    fn finished(&mut self, result: std::io::Result<()>, cx: &mut Context<Self>) {
        self.saving = false;
        if let Err(error) = result {
            self.input.update(cx, |input, cx| {
                input.set_error(format!("Could not save draft. {error}"), cx);
            });
        }
        cx.notify();
    }
}

impl Render for Export {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        h_flex()
            .w_full()
            .gap_2()
            .px_2()
            .py_1()
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_sm()
                    .text_color(tokens.fg)
                    .child("Draft is too long to send in IRC."),
            )
            .child(
                action_button(
                    "irc-save-draft",
                    Intent::Quiet,
                    Some(IconName::Save),
                    "Save as file…",
                )
                .disabled(self.saving)
                .on_click(cx.listener(|this, _, _, cx| this.save(cx))),
            )
    }
}
