//! A notice above content that says something about all of it, with what the
//! person can do about it.

use gpui_kit::component::{Icon, h_flex, v_flex};
use gpui_kit::{
    AnyElement, InteractiveElement as _, IntoElement, ParentElement as _,
    StatefulInteractiveElement as _, Styled as _, TestSupportExt as _,
};
use subspace_core::text::escape_markdown;
use subspace_lucide::IconName;

use super::{Words, text_key};
use crate::rich;
use crate::tokens::{Tokens, Tone};

const FILL: f32 = 0.08;
const EDGE: f32 = 0.4;
/// The height of a line of the text, which the glyph is centred on.
const LINE: f32 = 1.5;

/// What a notice tells the person, which picks its colour and its glyph.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoticeKind {
    /// How to read the content.
    Info,
    /// Something changed that the person has to decide about.
    Warning,
}

/// A tinted box, bordered alike on every side. The title leads into the
/// message, and the actions wrap under them. The caller keeps `instance`
/// unique in its view.
pub fn notice(
    tokens: &Tokens,
    instance: &'static str,
    kind: NoticeKind,
    words: Words,
    actions: impl IntoIterator<Item = impl IntoElement>,
) -> AnyElement {
    let (tone, glyph) = match kind {
        NoticeKind::Info => (Tone::Blue, IconName::Info),
        NoticeKind::Warning => (Tone::Yellow, IconName::TriangleAlert),
    };
    let tone = tokens.tone(tone);
    let [title, message] = [&words.title, &words.message].map(|text| escape_markdown(text));
    let text = rich::rich_text(
        text_key(instance, "notice", "message", &words.title),
        rich::Format::Markdown,
        &format!("**{title}** {message}"),
    )
    .chat(words.chat);
    let mut actions = actions.into_iter().peekable();
    let row = actions
        .peek()
        .is_some()
        .then(|| h_flex().flex_wrap().gap_2().children(actions));
    h_flex()
        .id(instance)
        .role(gpui_kit::accesskit::Role::Status)
        .test_support()
        .w_full()
        .min_w_0()
        .items_start()
        .gap_2()
        .px_3()
        .py_2()
        .border_1()
        .border_color(tone.opacity(EDGE))
        .rounded(tokens.surface_radius)
        .bg(tone.opacity(FILL))
        .text_size(tokens.row_font)
        .text_color(tokens.fg)
        .child(
            h_flex()
                .flex_none()
                .h(tokens.row_font * LINE)
                .child(Icon::from(glyph).size_4().text_color(tone)),
        )
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .gap_2()
                .child(text)
                .children(row),
        )
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use gpui_kit::component::button::Button;
    use gpui_kit::test::{TestSupportExt as _, TestWindowExt as _};
    use gpui_kit::{
        Context, InteractiveElement as _, IntoElement, ParentElement as _, Render, Styled as _,
        TestAppContext, Window, div, px,
    };

    use super::{NoticeKind, Words, notice};
    use crate::Tokens;

    const NARROW: f32 = 220.;

    struct Narrow;

    impl Render for Narrow {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let actions = ["restore", "back"].map(|id| Button::new(id).label("Restore revision 3"));
            div().id("host").test_support().w(px(NARROW)).child(notice(
                &Tokens::one_dark(),
                "notice",
                NoticeKind::Info,
                Words::new("Revision *3*.", "Restoring it loses nothing."),
                actions,
            ))
        }
    }

    #[gpui_kit::test]
    fn a_narrow_notice_wraps_its_actions_and_stays_in_its_place(cx: &mut TestAppContext) {
        cx.update(gpui_kit::component::init);
        let (_, cx) = cx.add_window_view(|_, _| Narrow);
        cx.update(|window, cx| {
            window.render_frame(cx);
            window.render_frame(cx);
            let host = window.find("host").bounds();
            let [first, second] = ["restore", "back"].map(|id| window.find(id).bounds());
            assert!(first.right() <= host.right() && second.right() <= host.right());
            assert!(second.top() >= first.bottom());
        });
    }
}
