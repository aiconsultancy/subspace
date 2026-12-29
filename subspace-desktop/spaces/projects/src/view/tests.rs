mod harness;
mod input;
mod inspector;
mod milestone_preview;
mod navigator;
mod open_documents;
mod recent;
mod toolbar;

pub(crate) use harness::*;
pub(crate) use input::*;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    AppContext as _, Bounds, TestAppContext, VisualTestContext, WindowBounds, WindowOptions, px,
    size,
};
use subspace_framework::dashboard::Dashboard as _;
use subspace_framework::dashboard::workspace::READING_WIDTH_PX;

use crate::{ProjectSection, Projects};

#[gpui_kit::test]
fn overview_and_milestones_center_the_issues_reading_width(cx: &mut TestAppContext) {
    cx.update(gpui_kit::init);
    for width in [1440., 880.] {
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                Default::default(),
                size(px(width), px(800.)),
            ))),
            ..Default::default()
        };
        let opening = cx.update(|cx| {
            gpui_kit::open_window(options, cx, |window, cx| {
                cx.new(|cx| Projects::new(window, cx))
            })
        });
        let (window, board) = cx.foreground_executor().block_test(opening).unwrap();
        let view = VisualTestContext::from_window(window, cx).into_mut();
        for section in [ProjectSection::Overview, ProjectSection::Milestones] {
            board.update(view, |board, cx| {
                board.section = section;
                cx.notify();
            });
            view.update(|window, cx| {
                window.render_frame(cx);
                let pane = window.find("workspace-pane").bounds();
                let column = window.find("projects-record-column").bounds();
                let expected = pane.size.width.min(px(READING_WIDTH_PX));
                assert!((column.size.width - expected).abs() <= px(1.));
                assert!(
                    ((column.left() - pane.left()) - (pane.right() - column.right())).abs()
                        <= px(1.)
                );
            });
        }
    }
}
