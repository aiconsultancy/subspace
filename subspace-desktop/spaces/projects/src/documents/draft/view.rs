//! The draft on show in its document's tab: its title and text to edit, or a
//! comparison with the other text it has met.

use gpui_kit::component::{Disableable as _, v_flex};
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement, ParentElement as _, Pixels, Render,
    Styled as _, TestSupportExt as _, Window, px,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    feedback::{self, NoticeKind},
    fields::{self, InputRole},
    markdown_editor::MarkdownField,
};
use subspace_framework::lucide::IconName;

use super::{clash::Clash, editor::DraftEditor};
use crate::documents::page::words;

/// What a window has around the text field: its bars, the title field and the
/// formatting bar.
const AROUND_TEXT: Pixels = px(340.);
const LEAST_TEXT: Pixels = px(240.);

impl Render for DraftEditor {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let error = self.error.as_ref();
        let page = v_flex()
            .id("document-draft")
            .test_support()
            .min_w_0()
            .gap_4()
            .children(
                error.map(|error| fields::field_error(&tokens, "document-draft-error", error)),
            );
        if let Some(clash) = &self.clash {
            return page
                .child(self.question(clash, &tokens, cx))
                .child(clash.comparison.clone());
        }
        let height = (window.viewport_size().height - AROUND_TEXT).max(LEAST_TEXT);
        page.children(self.set_aside(&tokens, cx))
            .child(fields::form_field(
                "Title",
                fields::input(&self.title, InputRole::Configuration, "Title")
                    .disabled(self.locked()),
            ))
            .child(
                MarkdownField::new(&self.content, "document-draft-mode", "Content")
                    .h(height)
                    .readonly(self.locked()),
            )
    }
}

impl DraftEditor {
    /// What the draft has met, and which text to go on with.
    fn question(&self, clash: &Clash, tokens: &Tokens, cx: &Context<Self>) -> AnyElement {
        let question = clash.other.question();
        let settle = |keep| cx.listener(move |this, _, window, cx| this.settle(keep, window, cx));
        let locked = self.locked();
        let actions = [
            action_button("document-draft-keep", Intent::Primary, None, question.keep)
                .disabled(locked)
                .on_click(settle(true)),
            action_button("document-draft-take", Intent::Neutral, None, question.take)
                .disabled(locked)
                .on_click(settle(false)),
        ];
        let words = words(question.title, question.message);
        feedback::notice(
            tokens,
            "document-draft-clash",
            NoticeKind::Warning,
            words,
            actions,
        )
    }

    /// The text that is kept beside the draft, and the way back to it.
    fn set_aside(&self, tokens: &Tokens, cx: &Context<Self>) -> Option<AnyElement> {
        if self.draft.set_aside.is_empty() {
            return None;
        }
        let actions = [
            action_button(
                "document-draft-back",
                Intent::Neutral,
                Some(IconName::RotateCcw),
                "Go back to it",
            )
            .disabled(self.locked())
            .on_click(cx.listener(|this, _, window, cx| this.go_back(window, cx))),
            action_button(
                "document-draft-copy",
                Intent::Neutral,
                Some(IconName::Copy),
                "Copy it",
            )
            .on_click(cx.listener(|this, _, _, cx| this.copy_set_aside(cx))),
        ];
        let words = words(
            "Your other text is kept.",
            "It stays on this computer until you publish or discard this draft.",
        );
        Some(feedback::notice(
            tokens,
            "document-draft-aside",
            NoticeKind::Info,
            words,
            actions,
        ))
    }
}
