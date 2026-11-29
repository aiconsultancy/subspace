use gpui_kit::TestAppContext;
use gpui_kit::test::TestWindowExt as _;

use super::open_gallery;

#[gpui_kit::test]
fn the_inspector_sample_keeps_focus_after_redraw(cx: &mut TestAppContext) {
    let (gallery, mut cx) = open_gallery(cx);
    cx.update(|window, cx| {
        gallery.update(cx, |gallery, cx| {
            gallery.reveal("workspace::InspectorTab", window, cx);
        });
        window.render_frame(cx);
        window.click("gallery-focus-thread", cx);
        window.render_frame(cx);
        assert_eq!(
            window
                .within("gallery-sample:inspector-tabs")
                .find(("workspace-inspector-tab", 1usize))
                .focused(),
            Some(true)
        );
    });
}
