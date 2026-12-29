//! The feedback and forms shown around the threads.
use super::{CommentsPane, Discussion, Place, Slot, row};
use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement, ParentElement as _, Styled as _,
    TestSupportExt as _, div,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    feedback, rich,
};
use subspace_framework::lucide::IconName;
impl CommentsPane {
    pub(super) fn status(&self, tokens: &Tokens, cx: &mut Context<Self>) -> Option<AnyElement> {
        let discussion = self.discussion.read(cx);
        if let Some(error) = &discussion.error {
            let words = format!("Comments couldn't be read. {error}");
            return Some(
                v_flex()
                    .items_start()
                    .gap_2()
                    .id("document-comments-error")
                    .test_support()
                    .child(rich::plain_text("comments-error-message", &words))
                    .child(
                        action_button(
                            "document-comments-retry",
                            Intent::Neutral,
                            Some(IconName::RotateCw),
                            "Retry",
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.discussion.update(cx, Discussion::read);
                        })),
                    )
                    .into_any_element(),
            );
        }
        let Some(threads) = &discussion.threads else {
            let loading =
                feedback::loading_line(tokens, "document-comments-loading", "Loading comments…");
            return Some(loading.into_any_element());
        };
        threads.is_empty().then(|| {
            feedback::empty_line(tokens, "comments-empty-message", "No comments yet.")
                .id("document-comments-empty")
                .test_support()
                .into_any_element()
        })
    }

    /// The form for a new comment, or why there is none. Text that was typed
    /// before the document became read-only stays.
    pub(super) fn new_comment(&self, tokens: &Tokens, cx: &mut Context<Self>) -> AnyElement {
        let reason = self.reading.read_only.map(|reason| {
            let reason = reason.explanation();
            let kept = self.discussion.read(cx).unsent();
            let words = if kept {
                format!("{reason} Copy your text before you close it.")
            } else {
                reason.to_owned()
            };
            div()
                .text_color(tokens.muted)
                .id("document-comments-read-only")
                .test_support()
                .child(rich::plain_text("comments-read-only-message", &words))
        });
        let form = self.forms.contains_key(&Slot::New);
        let form = form.then(|| {
            v_flex()
                .w_full()
                .min_w_0()
                .gap_2()
                .children(row::new_quote(self, tokens, cx))
                .children(self.form(&Slot::New, tokens, cx))
        });
        v_flex()
            .w_full()
            .min_w_0()
            .gap_2()
            .children(reason)
            .children(form)
            .into_any_element()
    }

    /// The form of `slot`, with why its text was refused.
    pub(in crate::documents::comments) fn form(
        &self,
        slot: &Slot,
        tokens: &Tokens,
        cx: &Context<Self>,
    ) -> Option<AnyElement> {
        let form = self.forms.get(slot)?;
        let place = Place::Form(slot.clone());
        Some(
            v_flex()
                .w_full()
                .min_w_0()
                .gap_2()
                .child(form.view.clone())
                .children(self.refusal(&place, tokens, cx))
                .into_any_element(),
        )
    }

    /// Why the write that began at `place` was refused.
    pub(in crate::documents::comments) fn refusal(
        &self,
        place: &Place,
        tokens: &Tokens,
        cx: &Context<Self>,
    ) -> Option<AnyElement> {
        let refused = self.discussion.read(cx).refused.as_ref();
        let (_, words) = refused.filter(|(at, _)| at == place)?;
        Some(
            div()
                .w_full()
                .min_w_0()
                .text_color(tokens.red)
                .id("document-comment-refused")
                .test_support()
                .child(rich::plain_text("comment-refusal-message", words))
                .into_any_element(),
        )
    }
}
