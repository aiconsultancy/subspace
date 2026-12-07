use gpui_kit::{AppContext as _, Entity, TestAppContext, VisualTestContext};
use subspace_framework::dashboard::Dashboard;

use crate::Projects;

pub(crate) fn mount(cx: &mut TestAppContext) -> (Entity<Projects>, &mut VisualTestContext) {
    cx.update(gpui_kit::init);
    let opening = cx.update(|cx| {
        gpui_kit::open_window(Default::default(), cx, |window, cx| {
            cx.new(|cx| Projects::new(window, cx))
        })
    });
    let (window, board) = cx.foreground_executor().block_test(opening).unwrap();
    let view = VisualTestContext::from_window(window, cx).into_mut();
    (board, view)
}
