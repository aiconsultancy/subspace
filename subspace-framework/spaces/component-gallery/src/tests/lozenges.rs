use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{ElementId, SharedString, TestAppContext, Window};

use super::open_gallery;

const GROUPS: [&str; 4] = [
    "gallery-sample:lozenge-compact",
    "gallery-sample:lozenge-regular",
    "gallery-sample:lozenge-roomy",
    "gallery-sample:lozenge-joined",
];

fn segment(group: &'static str, key: &'static str) -> ElementId {
    ElementId::from((ElementId::from(group), SharedString::from(key)))
}

fn assert_choices(window: &Window, choices: [&str; 4]) {
    for (group, chosen) in GROUPS.into_iter().zip(choices) {
        for key in ["open", "mine", "closed"] {
            assert_eq!(
                window.find(segment(group, key)).selected(),
                Some(key == chosen),
                "{group}: {key}"
            );
        }
    }
}

#[gpui_kit::test]
fn joined_lozenge_samples_keep_independent_mouse_and_keyboard_choices(cx: &mut TestAppContext) {
    let (gallery, mut cx) = open_gallery(cx);
    cx.update(|window, cx| {
        gallery.update(cx, |gallery, cx| {
            gallery.reveal("lozenge::LozengeGroup", window, cx)
        });
        window.render_frame(cx);
        assert_choices(window, ["mine"; 4]);
        for (ix, group) in GROUPS.into_iter().enumerate() {
            window.click(segment(group, "closed"), cx);
            window.render_frame(cx);
            let mut choices = ["mine"; 4];
            choices[ix] = "closed";
            assert_choices(window, choices);
            for _ in 0..64 {
                window.focus_next(cx);
                window.render_frame(cx);
                if window.find(segment(group, "closed")).focused() == Some(true) {
                    break;
                }
            }
            assert_eq!(window.find(segment(group, "closed")).focused(), Some(true));
            window.press("left", cx);
            window.render_frame(cx);
            assert_choices(window, ["mine"; 4]);
        }
    });
}
