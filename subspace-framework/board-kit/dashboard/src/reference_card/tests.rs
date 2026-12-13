//! Reference cards keep their geometry inside the shared surface and edge;
//! hover cards add the lifting shadow.
use super::{CARD_EDGE_PX, CARD_PAD_Y_REM, Treatment, frame, tile};
use crate::{Tokens, Tone};
use gpui_kit::component::button::Button;
use gpui_kit::{Element as _, IntoElement as _, Styled as _, TestAppContext, div, px, rems};

#[gpui_kit::test]
fn passive_frames_keep_treatment_geometry_inside_a_two_pixel_edge(cx: &mut TestAppContext) {
    cx.update(gpui_kit::init);
    cx.update(|cx| {
        let tokens = Tokens::one_dark();
        for (treatment, radius) in [
            (Treatment::Outline, tokens.surface_radius),
            (Treatment::Accent(Tone::Muted), px(0.)),
        ] {
            let mut element = frame(div(), treatment, &tokens, cx);
            let style = element.style();
            assert_eq!(style.background, Some(tokens.card_surface().into()));
            assert_ne!(style.background, Some(tokens.surface.into()));
            assert_eq!(style.border_color, Some(tokens.card_edge()));
            assert_eq!(style.border_widths.top, Some(px(CARD_EDGE_PX).into()));
            assert_eq!(style.border_widths.left, Some(px(CARD_EDGE_PX).into()));
            assert_eq!(style.padding.top, Some(rems(CARD_PAD_Y_REM).into()));
            assert_eq!(style.corner_radii.top_left, Some(radius.into()));
            let shadows = style.box_shadow.clone().unwrap_or_default();
            assert!(!shadows.is_empty());
            assert!(
                shadows
                    .iter()
                    .all(|shadow| shadow.color == tokens.card_shadow()
                        && shadow.blur_radius > px(0.))
            );
            assert!(element.into_element().a11y_role().is_none());
        }
    });
}

#[gpui_kit::test]
fn inline_tiles_share_the_card_surface_and_edge_without_a_shadow(cx: &mut TestAppContext) {
    cx.update(gpui_kit::init);
    cx.update(|cx| {
        let tokens = Tokens::one_dark();
        for treatment in [Treatment::Outline, Treatment::Accent(Tone::Muted)] {
            let mut button = tile(Button::new("tile"), treatment, &tokens, cx);
            let style = button.style();
            assert_eq!(style.background, Some(tokens.card_surface().into()));
            assert_eq!(style.border_color, Some(tokens.card_edge()));
            assert_eq!(style.border_widths.top, Some(px(CARD_EDGE_PX).into()));
            assert_eq!(style.border_widths.left, Some(px(CARD_EDGE_PX).into()));
            assert_eq!(style.padding.top, Some(rems(CARD_PAD_Y_REM).into()));
            assert!(style.box_shadow.as_ref().is_none_or(Vec::is_empty));
        }
    });
}
