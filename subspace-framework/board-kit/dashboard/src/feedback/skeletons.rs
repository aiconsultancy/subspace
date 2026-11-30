//! Placeholders while content loads: list rows, and lines of prose.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Div, ElementId, InteractiveElement as _, IntoElement as _, ParentElement as _,
    Role, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, TextStyle, div, px,
    relative,
};

use crate::tokens::Tokens;

/// Preserve the existing fixed-pixel list skeleton geometry at every zoom level.
const SKELETON_BAR_HEIGHT_PX: f32 = 8.;
const SKELETON_LEADING_INSET_PX: f32 = 26.;
const SKELETON_ID_WIDTH_PX: f32 = 48.;
const SKELETON_TITLE_WIDTHS_PX: [f32; 8] = [220., 300., 180., 260., 240., 150., 280., 200.];
const SKELETON_PARENT_INTERVAL: usize = 4;
const SKELETON_BAR_OPACITY: f32 = 0.6;
/// Full lines of a text skeleton, as shares of the width, then the last line.
const TEXT_WIDTHS: [f32; 3] = [1.0, 0.94, 0.86];
const TEXT_LAST_WIDTH: f32 = 0.55;

/// Placeholder rows while a list loads for the first time.
pub fn skeleton(tokens: &Tokens) -> Div {
    let bar = |width: f32| {
        div()
            .h(px(SKELETON_BAR_HEIGHT_PX))
            .w(px(width))
            .rounded(tokens.control_radius)
            .bg(tokens.line.opacity(SKELETON_BAR_OPACITY))
    };
    v_flex().w_full().children(
        SKELETON_TITLE_WIDTHS_PX
            .iter()
            .enumerate()
            .map(|(i, width)| {
                let parent = i % SKELETON_PARENT_INTERVAL == 0;
                h_flex()
                    .h(tokens.row_height)
                    .gap_2()
                    .pl(if parent {
                        px(SKELETON_LEADING_INSET_PX)
                    } else {
                        px(SKELETON_LEADING_INSET_PX) + tokens.indent
                    })
                    .border_b_1()
                    .border_color(tokens.hair)
                    .when(parent, |row| row.bg(tokens.pane))
                    .child(bar(SKELETON_ID_WIDTH_PX))
                    .child(bar(*width))
            }),
    )
}

/// Placeholder text while a block of prose loads, such as a description:
/// `lines` bars, each one line of body text high, the last one shorter, as a
/// paragraph ends. The block is a status named "Loading…" for assistive
/// technology.
// qual:api - detail panels place it where their text will show.
pub fn text_skeleton(tokens: &Tokens, id: impl Into<ElementId>, lines: usize) -> AnyElement {
    let body = TextStyle {
        font_size: tokens.row_font.into(),
        ..TextStyle::default()
    };
    // The body font is in pixels and GPUI's default line height is relative
    // to that font, so this calculation does not depend on the window rem.
    let line = body.line_height_in_pixels(tokens.row_font);
    v_flex()
        .id(id)
        .role(Role::Status)
        .aria_label("Loading…")
        .w_full()
        .children((0..lines).map(|index| {
            let width = if index + 1 == lines {
                TEXT_LAST_WIDTH
            } else {
                TEXT_WIDTHS[index % TEXT_WIDTHS.len()]
            };
            h_flex().h(line).child(
                div()
                    .h(px(SKELETON_BAR_HEIGHT_PX))
                    .w(relative(width))
                    .rounded(tokens.control_radius)
                    .bg(tokens.line.opacity(SKELETON_BAR_OPACITY)),
            )
        }))
        .test_support()
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use gpui_kit::component::v_flex;
    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{
        Context, InteractiveElement as _, IntoElement, ParentElement as _, Render, Role,
        Styled as _, TestAppContext, TestSupportExt as _, Window, div, px,
    };

    use super::text_skeleton;
    use crate::Tokens;

    #[gpui_kit::test]
    fn a_text_skeleton_draws_its_lines_as_one_named_loading_block(cx: &mut TestAppContext) {
        struct Prose;
        impl Render for Prose {
            fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                let tokens = Tokens::one_dark();
                v_flex()
                    .w(px(400.))
                    .child(text_skeleton(&tokens, "prose-loading", 3))
                    .child(
                        div()
                            .id("prose")
                            .text_size(tokens.row_font)
                            .child("First line\nSecond line\nThird line")
                            .test_support(),
                    )
            }
        }
        cx.update(gpui_kit::component::init);
        let (_, cx) = cx.add_window_view(|_, _| Prose);
        cx.update(|window, cx| {
            window.render_frame(cx);
            let block = window.find("prose-loading");
            assert_eq!(block.role(), Some(Role::Status));
            assert_eq!(block.label(), Some("Loading…"));
            assert_eq!(
                block.bounds().size.height,
                window.find("prose").bounds().size.height,
            );
            assert_eq!(block.bounds().size.width, px(400.));
        });
    }
}
