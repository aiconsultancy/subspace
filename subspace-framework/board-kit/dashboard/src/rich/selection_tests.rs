//! The Comment button follows the visible selection.

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Modifiers, TestAppContext, VisualTestContext};

use super::{TEXT, draw, open};

fn offered(cx: &mut VisualTestContext) -> bool {
    cx.update(|window, _| window.try_find("comment").is_some())
}

#[gpui_kit::test]
fn selected_text_offers_a_comment_on_its_exact_markdown(cx: &mut TestAppContext) {
    let (fixture, cx) = open(TEXT, &[], cx);
    assert!(!offered(cx));
    fixture.select("The", " it,", cx);
    assert!(offered(cx));
    cx.update(|window, cx| window.click("comment", cx));
    draw(cx);
    let through = TEXT.find(" or cross").unwrap();
    assert_eq!(
        fixture.heard.borrow().comments,
        [Some(TEXT[..through].to_owned())]
    );
    assert!(offered(cx), "its owner clears the selection");
    let elsewhere = fixture.before("cross", cx);
    cx.simulate_click(elsewhere, Modifiers::default());
    draw(cx);
    assert!(!offered(cx));
}

#[gpui_kit::test]
fn a_selection_without_a_place_in_the_markdown_has_no_passage(cx: &mut TestAppContext) {
    let (fixture, cx) = open(TEXT, &[], cx);
    fixture.select("Plot", "\\[map", cx);
    cx.update(|window, cx| window.click("comment", cx));
    assert_eq!(fixture.heard.borrow().comments, [None]);
}

#[gpui_kit::test]
fn the_comment_offer_leaves_with_the_selection(cx: &mut TestAppContext) {
    let source = format!("{TEXT}\n\n{}", "A line of text.\n\n".repeat(40));
    let (fixture, cx) = open(&source, &[], cx);
    fixture.select("The", " it,", cx);
    assert!(offered(cx));
    fixture.page.update(cx, |page, cx| {
        page.scroll.scroll_to_bottom();
        cx.notify();
    });
    draw(cx);
    assert!(!offered(cx));
}
