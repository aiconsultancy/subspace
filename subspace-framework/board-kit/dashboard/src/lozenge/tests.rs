use gpui_kit::{Hsla, Rgba, rgb};

use super::{chosen_colours, step_choice, surfaces, tab_stop};
use crate::contrast::{composite, ratio_over};
use crate::tokens::Tokens;

fn solid(hex: u32) -> Hsla {
    rgb(hex).into()
}

/// A fictional theme with a yellow accent, faint on its light surfaces: the
/// colours that a lozenge reads, which are the accent, the window, panel and
/// dialog surfaces, the text and the outline.
fn yellow_accent(dark: bool) -> Tokens {
    let (bg, panel, fg, line, strong) = if dark {
        (0x1c1c1c, 0x292929, 0xf5f5f5, 0x4a4a4a, 0xffffff)
    } else {
        (0xf5f5f5, 0xffffff, 0x292929, 0xe0e0e0, 0x000000)
    };
    Tokens {
        accent: solid(0xffcc00),
        bg: solid(bg),
        sidebar: solid(bg),
        pane: solid(panel),
        surface: solid(panel),
        fg: solid(fg),
        fg_strong: solid(strong),
        line: solid(line),
        ..Tokens::one_dark()
    }
}

fn over(colour: Hsla, surface: Rgba) -> Rgba {
    composite(colour.into(), surface)
}

#[test]
fn the_chosen_lozenge_keeps_three_to_one_against_an_unchosen_one() {
    for (dark, tokens) in [
        (true, yellow_accent(true)),
        (false, yellow_accent(false)),
        (true, Tokens::one_dark()),
    ] {
        let chosen = chosen_colours(&tokens);
        for surface in surfaces(&tokens) {
            let fill = over(chosen.fill, surface);
            // The chosen outline against the unchosen lozenge's fill (the
            // surface) and outline, and against its own fill.
            for against in [surface, over(tokens.line, surface), fill] {
                let ratio = ratio_over(chosen.outline.into(), against);
                assert!(ratio >= 3.0, "dark {dark}: outline {ratio:.2}");
            }
            let label = ratio_over(chosen.label.into(), fill);
            assert!(label >= 4.5, "dark {dark}: label {label:.2}");
            // The focus ring, inside the outline, reads on the chosen fill.
            let ring = ratio_over(tokens.fg_strong.into(), fill);
            assert!(ring >= 3.0, "dark {dark}: ring {ring:.2}");
        }
    }
}

#[test]
fn a_dark_theme_keeps_its_own_accent() {
    let tokens = yellow_accent(true);
    let chosen = chosen_colours(&tokens);
    assert_eq!(chosen.outline, tokens.accent);
    assert_eq!(chosen.label, tokens.accent);
}

#[test]
fn the_arrow_keys_skip_disabled_lozenges_and_stop_at_the_ends() {
    let disabled = [false, true, false];
    assert_eq!(step_choice(&disabled, 0, 1), Some(2));
    assert_eq!(step_choice(&disabled, 2, -1), Some(0));
    assert_eq!(step_choice(&disabled, 2, 1), None);
    assert_eq!(step_choice(&disabled, 0, -1), None);
}

#[test]
fn the_tab_stop_is_the_chosen_lozenge_or_the_first_enabled_one() {
    assert_eq!(tab_stop(&[false, false], Some(1)), Some(1));
    assert_eq!(tab_stop(&[true, false], None), Some(1));
    assert_eq!(tab_stop(&[false, true], Some(1)), Some(0));
    assert_eq!(tab_stop(&[true, true], None), None);
}

mod rendered {
    use std::cell::Cell;
    use std::rc::Rc;

    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{
        Context, ElementId, IntoElement, ParentElement as _, Render, Role, TestAppContext,
        VisualTestContext, Window, div, px,
    };

    use crate::lozenge::{Lozenge, LozengeGroup};

    /// Side, Top and a disabled Bottom, choosing as the person does.
    struct Group {
        chosen: Rc<Cell<usize>>,
        joined: bool,
    }

    impl Render for Group {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let chosen = self.chosen.clone();
            let group = if self.joined {
                LozengeGroup::joined("place", "Position")
            } else {
                LozengeGroup::new("place", "Position")
            };
            let group = group
                .item(Lozenge::new("side", "Side"))
                .item(Lozenge::new("top", "Top").count("2"))
                .item(Lozenge::new("bottom", "Bottom").disabled(true))
                .selected(Some(self.chosen.get()))
                .on_select(move |index, _, _| chosen.set(*index));
            div().child(group)
        }
    }

    fn id(key: &'static str) -> ElementId {
        ElementId::from((ElementId::from("place"), gpui_kit::SharedString::from(key)))
    }

    fn mount(cx: &mut TestAppContext, joined: bool) -> (Rc<Cell<usize>>, &mut VisualTestContext) {
        let chosen = Rc::new(Cell::new(0));
        let shared = chosen.clone();
        let (_, cx) = cx.add_window_view(move |_, _| Group {
            chosen: shared,
            joined,
        });
        cx.update(|window, cx| window.render_frame(cx));
        (chosen, cx)
    }

    #[gpui_kit::test]
    fn the_group_is_a_radio_group_of_radio_buttons(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let (_, cx) = mount(cx, false);
        cx.update(|window, _| {
            assert_eq!(window.find("place").role(), Some(Role::RadioGroup));
            let side = window.find(id("side"));
            assert_eq!(side.role(), Some(Role::RadioButton));
            assert_eq!(side.selected(), Some(true));
            assert_eq!(window.find(id("top")).selected(), Some(false));
        });
    }

    #[gpui_kit::test]
    fn the_arrows_choose_skip_disabled_and_a_click_chooses(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        for joined in [false, true] {
            let (chosen, cx) = mount(cx, joined);
            cx.update(|window, cx| {
                let bounds = |window: &Window| {
                    ["side", "top", "bottom"].map(|key| window.find(id(key)).bounds())
                };
                let before = bounds(window);
                let [side, top, bottom] = before;
                if joined {
                    assert_eq!(side.size.height, px(22.));
                    assert_eq!(top.origin.x, side.origin.x + side.size.width);
                    assert_eq!(bottom.origin.x, top.origin.x + top.size.width);
                }
                window.focus_next(cx);
                window.render_frame(cx);
                assert_eq!(window.find(id("side")).focused(), Some(true));
                window.press("right", cx);
                assert_eq!(chosen.get(), 1);
                window.render_frame(cx);
                assert_eq!(bounds(window), before, "selection must not move a segment");
                window.press("right", cx);
                assert_eq!(chosen.get(), 1, "the disabled lozenge is skipped");
                window.press("left", cx);
                assert_eq!(chosen.get(), 0);
                window.render_frame(cx);
                window.click(id("bottom"), cx);
                assert_eq!(chosen.get(), 0, "a disabled lozenge cannot be chosen");
                window.click(id("top"), cx);
                assert_eq!(chosen.get(), 1);
            });
        }
    }
}
