use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AppContext as _, Role, TestAppContext, point, px};

use super::super::{initialize, open_jig, open_section};
use super::slide;
use crate::jig::Section;

#[gpui_kit::test]
fn glass_previews_expose_the_space_samples_as_labels(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    initialize(root.path(), cx);
    let jig = open_jig(cx);
    for (section, sample) in [
        (Section::Controls, "jig-glass-control-sample"),
        (Section::Preview, "jig-glass-contrast-sample"),
    ] {
        open_section(jig, section, cx);
        cx.update_window(jig.into(), |_, window, cx| {
            window.render_frame(cx);
            let sample = window.within(sample);
            for label in ["Selected Space", "Other Space"] {
                let label_element = sample.find(label);
                assert_eq!(label_element.role(), Some(Role::Label));
                assert_eq!(label_element.label(), Some(label));
                assert_eq!(label_element.focused(), None);
            }
        })
        .unwrap();
    }
}

#[gpui_kit::test]
fn glass_controls_keep_the_sample_in_place_while_editing(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    initialize(root.path(), cx);
    let jig = open_jig(cx);
    open_section(jig, Section::Controls, cx);
    jig.update(cx, |jig, _, _| jig.scroll.set_offset(point(px(0.), px(0.))))
        .unwrap();
    let sample_bounds = |cx: &mut TestAppContext| {
        cx.update_window(jig.into(), |_, window, cx| {
            window.render_frame(cx);
            let sample = window
                .try_find("jig-glass-control-sample")
                .expect("the glass sample is visible in Controls")
                .bounds();
            assert!(
                sample.bottom() <= window.find("theme-designer-scroll").bounds().bottom(),
                "the sample fits above the scroll fold",
            );
            sample
        })
        .unwrap()
    };
    let bounds = sample_bounds(cx);
    slide(jig, "--glass-fill-opacity", 0., cx);
    slide(jig, "--glass-shadow-opacity", 0., cx);
    assert_eq!(sample_bounds(cx), bounds);
}
