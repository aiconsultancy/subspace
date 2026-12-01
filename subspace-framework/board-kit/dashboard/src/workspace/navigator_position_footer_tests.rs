use std::cell::Cell;
use std::rc::Rc;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    Context, InteractiveElement as _, IntoElement, ParentElement as _, Render, Styled as _,
    TestAppContext, TestSupportExt as _, VisualTestContext, Window, div, px,
};

use crate::workspace::{NavRow, Navigator, Pane, Workspace, navigator_position};

struct FooterFixture {
    queue_selected: Rc<Cell<bool>>,
}

impl Render for FooterFixture {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let queue_selected = self.queue_selected.clone();
        let navigator = Navigator::new("Copilot Agents")
            .row(NavRow::new("queue", "Queue").on_click(move |_, _, _| {
                queue_selected.set(true);
            }))
            .footer(
                div()
                    .id("navigator-footer-fixture")
                    .test_support()
                    .min_w_0()
                    .truncate()
                    .child(format!(
                        "API Decisions · {}",
                        "long display name ".repeat(32)
                    )),
            );
        div().w(px(360.)).h(px(400.)).child(
            Workspace::new("footer-workspace")
                .navigator(navigator)
                .pane(Pane::new("footer-pane").child(div().size_full())),
        )
    }
}

fn draw(cx: &mut VisualTestContext) {
    for _ in 0..3 {
        cx.update(|window, cx| window.render_frame(cx));
        cx.run_until_parked();
    }
}

#[gpui_kit::test]
fn a_long_footer_keeps_the_overflow_trigger_and_queue_reachable(cx: &mut TestAppContext) {
    cx.update(|cx| {
        gpui_kit::init(cx);
        crate::prefs::init_file(None, cx);
        navigator_position::set_top(true, cx);
    });
    let queue_selected = Rc::new(Cell::new(false));
    let selected = queue_selected.clone();
    let (_, cx) = cx.add_window_view(move |_, _| FooterFixture {
        queue_selected: selected,
    });
    draw(cx);

    cx.update(|window, cx| {
        let strip = window.find("workspace-navigator").bounds();
        let footer = window.find("navigator-footer-fixture").bounds();
        let trigger = window.find("overflow-toolbar-button");
        let trigger_bounds = trigger.bounds();
        let row = window.find("overflow-toolbar-row").bounds();
        assert!(footer.size.width < strip.size.width);
        assert!(trigger.visible());
        assert!(trigger_bounds.size.width > px(0.));
        assert!(trigger_bounds.left() >= row.left());
        assert!(trigger_bounds.right() <= row.right());
        window.click("overflow-toolbar-button", cx);
        window.within("popup-menu").click(0usize, cx);
    });
    assert!(queue_selected.get());
}
