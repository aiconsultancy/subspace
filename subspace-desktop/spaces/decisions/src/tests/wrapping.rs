//! Long values wrap within their column in a narrow window, rather than
//! running past it or shortening to an ellipsis.

use std::sync::Arc;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Bounds, Entity, Pixels, TestAppContext, VisualTestContext, px, size};

use crate::Decisions;
use crate::load::Leased;
use crate::tests::{mount, render, select};

/// An unbroken value far wider than any column.
const LONG: &str = "notes/relay-calibration/2026-12-01T10:00:00Z/an-unbroken-reference-that-is-far-wider-than-any-column-0123456789abcdef0123456789abcdef";

/// One line of the inspector's secondary text, with room to spare.
const ONE_LINE: f32 = 24.;

fn bounds(cx: &mut VisualTestContext, scope: &'static str, id: &'static str) -> Bounds<Pixels> {
    cx.update(|window, _| window.within(scope).find(id).bounds())
}

/// The Space in a window 900 points wide, both docks shown.
fn narrow(cx: &mut TestAppContext) -> (Entity<Decisions>, &mut VisualTestContext) {
    let (board, cx) = mount(cx);
    cx.simulate_resize(size(px(900.), px(900.)));
    render(cx);
    (board, cx)
}

fn assert_wraps_within(value: Bounds<Pixels>, column: Bounds<Pixels>) {
    assert!(
        value.right() <= column.right(),
        "{value:?} runs past {column:?}"
    );
    assert!(
        value.size.height > px(ONE_LINE),
        "{value:?} stays on one line"
    );
}

#[gpui_kit::test]
fn the_page_wraps_a_long_evidence_address(cx: &mut TestAppContext) {
    let (board, cx) = narrow(cx);
    board.update(cx, |board, _| {
        let read = board.reader.detail.clone();
        board.reader.detail = Arc::new(move |id, lease| match read(id, lease) {
            Leased::Read(lease, Ok(mut detail)) => {
                detail.item.evidence_reference = Some(format!("https://example.com/{LONG}"));
                Leased::Read(lease, Ok(detail))
            }
            other => other,
        });
    });
    board.update(cx, |board, cx| board.open_decision("d1", cx));
    render(cx);
    let page = bounds(cx, "decisions-workspace", "decisions-page");
    let reference = bounds(cx, "decisions-page", "inspector-fact:Reference");
    assert_wraps_within(reference, page);
}

#[gpui_kit::test]
fn the_inspector_wraps_a_long_address_and_tag(cx: &mut TestAppContext) {
    let (board, cx) = narrow(cx);
    board.update(cx, |board, _| {
        let read = board.reader.list.clone();
        board.reader.list = Arc::new(move |plan| match read(plan) {
            Leased::Read(lease, mut answer) => {
                for item in answer.found.iter_mut().flat_map(|found| &mut found.items) {
                    item.evidence_reference = Some(format!("https://example.com/{LONG}"));
                    item.tags = vec![LONG.to_owned()];
                }
                Leased::Read(lease, answer)
            }
            other => other,
        });
    });
    board.update(cx, |board, cx| board.read(true, cx));
    render(cx);
    select(&board, "d1", cx);
    render(cx);
    let inspector = bounds(cx, "decisions-workspace", "decisions-inspector");
    let reference = bounds(cx, "decisions-inspector", "inspector-fact:Reference");
    let tags = bounds(cx, "decisions-inspector", "inspector-fact:Tags");
    assert_wraps_within(reference, inspector);
    assert_wraps_within(tags, inspector);
}

#[gpui_kit::test]
fn a_long_comment_wraps_within_the_page(cx: &mut TestAppContext) {
    use super::comments::{ALEX, Spec, comment, page, quiet};
    let (board, cx) = narrow(cx);
    board.update(cx, |board, _| {
        board.comment_service = crate::comments::Service {
            read: Arc::new(|_, _| {
                Ok(page(vec![comment(&Spec {
                    id: "c1",
                    author: ALEX,
                    body: LONG,
                    version: 1,
                    parent: None,
                    replies: 0,
                })]))
            }),
            ..quiet()
        };
    });
    board.update(cx, |board, cx| board.open_decision("d1", cx));
    render(cx);
    render(cx);
    let page = bounds(cx, "decisions-workspace", "decisions-page");
    let body = bounds(cx, "decisions-page", "decisions-comment-body:c1");
    assert_wraps_within(body, page);
}
