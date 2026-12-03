use gpui_kit::{AppContext as _, Entity, TestAppContext, VisualTestContext};
use subspace_framework::dashboard::Dashboard;

use crate::Projects;

pub(crate) fn mount(cx: &mut TestAppContext) -> (Entity<Projects>, &mut VisualTestContext) {
    cx.update(gpui_kit::init);
    let (window, board) = cx.update(|cx| {
        gpui_kit::open_window(Default::default(), cx, |window, cx| {
            cx.new(|cx| Projects::new(window, cx))
        })
        .unwrap()
    });
    let view = VisualTestContext::from_window(window, cx).into_mut();
    (board, view)
}
